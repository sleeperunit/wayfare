"""Community open-question listing and direct fare reply persistence."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload
from sqlalchemy.orm.attributes import set_committed_value

from wayfare.domain.exceptions import SelfReplyNotAllowedError
from wayfare.domain.models import QuestionStatus, SurveyKind, TripCondition, VehicleMode
from wayfare.infrastructure.orm_models import (
    FareQuestionRecord,
    SurveyDispatchRecord,
    SurveyResponseRecord,
)
from wayfare.infrastructure.repositories.question_repository import (
    compute_live_question_summary,
    get_question_with_responses,
    maybe_finalize_question,
    sync_question_fare_to_corridor,
)


async def list_recent_open_questions(
    session: AsyncSession,
    *,
    exclude_device_id: UUID | None = None,
    limit: int = 6,
) -> list[FareQuestionRecord]:
    """List unexpired open community fare questions so nearby riders can answer."""
    now_utc = datetime.now(UTC)
    stmt = (
        select(FareQuestionRecord)
        .where(
            FareQuestionRecord.status == QuestionStatus.OPEN.value,
            FareQuestionRecord.expires_at > now_utc,
        )
        .options(
            selectinload(FareQuestionRecord.dispatches).selectinload(SurveyDispatchRecord.response)
        )
        .order_by(FareQuestionRecord.created_at.desc())
        .limit(limit * 2)
    )
    rows = list((await session.scalars(stmt)).all())
    if exclude_device_id is None:
        return rows[:limit]
    filtered = [
        row
        for row in rows
        if row.asker_device_id != exclude_device_id
        and not _device_already_answered(row, exclude_device_id)
    ]
    return filtered[:limit]


async def get_latest_question_for_asker(
    session: AsyncSession,
    asker_device_id: UUID,
) -> FareQuestionRecord | None:
    """Return the asker's most recent active or recently answered fare question."""
    recent_cutoff = datetime.now(UTC) - timedelta(hours=6)
    stmt = (
        select(FareQuestionRecord)
        .where(
            FareQuestionRecord.asker_device_id == asker_device_id,
            FareQuestionRecord.expires_at > recent_cutoff,
        )
        .options(
            selectinload(FareQuestionRecord.dispatches).selectinload(SurveyDispatchRecord.response)
        )
        .order_by(FareQuestionRecord.created_at.desc())
        .limit(1)
    )
    return await session.scalar(stmt)


async def record_direct_question_reply(
    session: AsyncSession,
    *,
    question_id: UUID,
    device_id: UUID,
    fare_amount: int,
    vehicle_mode: VehicleMode | None,
    condition: TripCondition,
    landmark_tip: str | None,
) -> FareQuestionRecord | None:
    """Record a community commuter reply directly on an open fare question."""
    question = await get_question_with_responses(session, question_id)
    if question is None:
        return None
    if question.asker_device_id == device_id:
        raise SelfReplyNotAllowedError(
            "You cannot answer your own fare question. Use Set Fare if you already know the price."
        )
    now_utc = datetime.now(UTC)
    existing_dispatch = next(
        (disp for disp in question.dispatches if disp.target_device_id == device_id),
        None,
    )
    await _upsert_direct_dispatch_reply(
        session=session,
        question=question,
        existing_dispatch=existing_dispatch,
        device_id=device_id,
        fare_amount=fare_amount,
        vehicle_mode=vehicle_mode,
        condition=condition,
        landmark_tip=landmark_tip,
        now_utc=now_utc,
    )
    await session.flush()
    await maybe_finalize_question(session, question_id, reference_time=now_utc)
    refreshed = await get_question_with_responses(session, question_id)
    if refreshed is not None:
        live_summary = compute_live_question_summary(refreshed)
        if live_summary is not None:
            await sync_question_fare_to_corridor(session, refreshed, live_summary)
    return refreshed


def _device_already_answered(question: FareQuestionRecord, device_id: UUID) -> bool:
    return any(
        disp.target_device_id == device_id and disp.response is not None
        for disp in question.dispatches
    )


async def _upsert_direct_dispatch_reply(
    *,
    session: AsyncSession,
    question: FareQuestionRecord,
    existing_dispatch: SurveyDispatchRecord | None,
    device_id: UUID,
    fare_amount: int,
    vehicle_mode: VehicleMode | None,
    condition: TripCondition,
    landmark_tip: str | None,
    now_utc: datetime,
) -> None:
    mode_val = vehicle_mode.value if vehicle_mode else VehicleMode.BUS.value
    if existing_dispatch is None:
        new_dispatch = _create_answered_dispatch(question, device_id, now_utc)
        session.add(new_dispatch)
        await session.flush()
        _attach_direct_reply(
            session, new_dispatch, device_id, fare_amount, mode_val, condition, landmark_tip
        )
        return
    if existing_dispatch.response is None:
        existing_dispatch.delivery_status = "answered"
        existing_dispatch.answered_at = now_utc
        _attach_direct_reply(
            session, existing_dispatch, device_id, fare_amount, mode_val, condition, landmark_tip
        )
        return
    existing_dispatch.response.fare_amount = fare_amount
    existing_dispatch.response.vehicle_mode = mode_val
    existing_dispatch.response.condition = condition.value
    existing_dispatch.response.landmark_tip = landmark_tip


def _create_answered_dispatch(
    question: FareQuestionRecord,
    device_id: UUID,
    now_utc: datetime,
) -> SurveyDispatchRecord:
    return SurveyDispatchRecord(
        survey_kind=SurveyKind.LIVE_QUESTION.value,
        question_id=question.question_id,
        target_device_id=device_id,
        prompt_payload_json={
            "origin_label": question.origin_label,
            "destination_label": question.destination_label,
            "currency_code": "NGN",
        },
        delivery_status="answered",
        answered_at=now_utc,
        expires_at=question.expires_at,
    )


def _attach_direct_reply(
    session: AsyncSession,
    dispatch: SurveyDispatchRecord,
    device_id: UUID,
    fare_amount: int,
    mode_value: str,
    condition: TripCondition,
    landmark_tip: str | None,
) -> None:
    reply = SurveyResponseRecord(
        dispatch_id=dispatch.dispatch_id,
        device_id=device_id,
        fare_amount=fare_amount,
        vehicle_mode=mode_value,
        condition=condition.value,
        landmark_tip=landmark_tip,
        is_skipped=False,
    )
    session.add(reply)
    set_committed_value(dispatch, "response", reply)
