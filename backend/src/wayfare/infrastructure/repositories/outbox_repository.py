"""Transactional push outbox and survey dispatch persistence helpers."""

from __future__ import annotations

import random
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.models import SurveyDeviceProfile, SurveyKind
from wayfare.infrastructure.orm_models import (
    AnonymousDeviceRecord,
    PushOutboxRecord,
    SurveyDispatchRecord,
)

MAX_PUSH_ATTEMPTS = 5
BASE_BACKOFF_SECONDS = 15.0


@dataclass(frozen=True, slots=True)
class DispatchBatchSpec:
    """Parameters describing a survey dispatch batch sent to anonymous recipients."""

    survey_kind: SurveyKind
    question_id: UUID | None
    corridor_id: UUID | None
    origin_label: str
    destination_label: str
    currency_code: str
    ttl_minutes: int


async def persist_dispatches_and_outbox(
    *,
    session: AsyncSession,
    recipients: list[SurveyDeviceProfile],
    survey_kind: SurveyKind,
    question_id: UUID | None,
    corridor_id: UUID | None,
    origin_label: str,
    destination_label: str,
    currency_code: str,
    anchor_time: datetime,
    ttl_minutes: int,
) -> int:
    """Create SurveyDispatchRecord and PushOutboxRecord entries for each recipient."""
    spec = DispatchBatchSpec(
        survey_kind=survey_kind,
        question_id=question_id,
        corridor_id=corridor_id,
        origin_label=origin_label,
        destination_label=destination_label,
        currency_code=currency_code,
        ttl_minutes=ttl_minutes,
    )
    expires_at = anchor_time + timedelta(minutes=ttl_minutes)
    for recipient in recipients:
        await _persist_single_dispatch(
            session=session,
            device_uuid=UUID(recipient.device_id),
            spec=spec,
            anchor_time=anchor_time,
            expires_at=expires_at,
        )
    return len(recipients)


async def claim_due_outbox_batch(
    session: AsyncSession,
    *,
    reference_time: datetime | None = None,
    batch_size: int = 25,
) -> list[PushOutboxRecord]:
    """Claim a batch of queued push notifications atomically without blocking workers."""
    anchor_time = reference_time or datetime.now(UTC)
    stmt = (
        select(PushOutboxRecord)
        .where(
            PushOutboxRecord.status == "queued",
            PushOutboxRecord.next_attempt_at <= anchor_time,
        )
        .order_by(PushOutboxRecord.next_attempt_at.asc(), PushOutboxRecord.outbox_id.asc())
        .limit(batch_size)
        .with_for_update(skip_locked=True)
    )
    claimed = list((await session.scalars(stmt)).all())
    for entry in claimed:
        entry.status = "processing"
    await session.flush()
    return claimed


async def mark_outbox_sent(session: AsyncSession, outbox_id: int) -> None:
    """Mark a claimed push outbox row as successfully delivered."""
    record = await session.get(PushOutboxRecord, outbox_id)
    if record is not None:
        record.status = "sent"
        record.last_error = None


async def schedule_outbox_retry(
    session: AsyncSession,
    outbox_id: int,
    *,
    error_detail: str,
    is_permanent: bool = False,
    reference_time: datetime | None = None,
) -> None:
    """Retry transient failures with exponential backoff + jitter, or dead-letter."""
    record = await session.get(PushOutboxRecord, outbox_id)
    if record is None:
        return
    record.attempt_count += 1
    record.last_error = error_detail[:500]
    if is_permanent or record.attempt_count >= MAX_PUSH_ATTEMPTS:
        record.status = "dead"
        return
    anchor_time = reference_time or datetime.now(UTC)
    delay_seconds = BASE_BACKOFF_SECONDS * (2 ** (record.attempt_count - 1))
    jitter_seconds = random.uniform(0.0, delay_seconds * 0.3)
    record.status = "queued"
    record.next_attempt_at = anchor_time + timedelta(seconds=delay_seconds + jitter_seconds)


async def _persist_single_dispatch(
    *,
    session: AsyncSession,
    device_uuid: UUID,
    spec: DispatchBatchSpec,
    anchor_time: datetime,
    expires_at: datetime,
) -> None:
    dispatch = SurveyDispatchRecord(
        survey_kind=spec.survey_kind.value,
        question_id=spec.question_id,
        corridor_id=spec.corridor_id,
        target_device_id=device_uuid,
        prompt_payload_json={
            "survey_kind": spec.survey_kind.value,
            "origin_label": spec.origin_label,
            "destination_label": spec.destination_label,
            "currency_code": spec.currency_code,
        },
        delivery_status="pending",
        expires_at=expires_at,
    )
    session.add(dispatch)
    await session.flush()
    _add_survey_push_outbox(
        session=session,
        device_uuid=device_uuid,
        dispatch_id=dispatch.dispatch_id,
        spec=spec,
    )
    device_row = await session.get(AnonymousDeviceRecord, device_uuid)
    if device_row is not None:
        device_row.last_surveyed_at = anchor_time


def _add_survey_push_outbox(
    *,
    session: AsyncSession,
    device_uuid: UUID,
    dispatch_id: UUID,
    spec: DispatchBatchSpec,
) -> None:
    session.add(
        PushOutboxRecord(
            device_id=device_uuid,
            topic=f"survey-{dispatch_id.hex[:12]}",
            ttl_seconds=spec.ttl_minutes * 60,
            payload_json={
                "kind": "survey_request",
                "dispatch_id": str(dispatch_id),
                "survey_kind": spec.survey_kind.value,
                "origin_label": spec.origin_label,
                "destination_label": spec.destination_label,
                "title": f"Quick Tfare Check: {spec.origin_label} -> {spec.destination_label}",
                "body": "Tap to share the current fare (~5s) and help commuters nearby.",
                "url": f"/survey/{dispatch_id}",
            },
        )
    )
