"""Lifespan-managed async background workers for Web Push and survey scheduling."""

from __future__ import annotations

import asyncio
import random
from contextlib import suppress
from datetime import UTC, datetime

import structlog
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from wayfare.infrastructure.orm_models import AnonymousDeviceRecord, PushOutboxRecord
from wayfare.infrastructure.repositories.device_repository import clear_expired_push_subscription
from wayfare.infrastructure.repositories.outbox_repository import (
    claim_due_outbox_batch,
    mark_outbox_sent,
    schedule_outbox_retry,
)
from wayfare.infrastructure.repositories.question_repository import finalize_ready_questions
from wayfare.infrastructure.repositories.survey_repository import (
    enqueue_random_analytical_survey,
    find_stale_corridors,
)
from wayfare.infrastructure.web_push_client import (
    AsyncWebPushClient,
    PushOutcome,
    PushSubscriptionTarget,
)

LOGGER = structlog.get_logger(__name__)


class BackgroundWorkerManager:
    """Coordinates push outbox delivery, question finalization, and random surveys."""

    def __init__(
        self,
        *,
        session_factory: async_sessionmaker[AsyncSession],
        push_client: AsyncWebPushClient,
        survey_scheduler_enabled: bool,
        survey_interval_seconds: int,
    ) -> None:
        self._session_factory = session_factory
        self._push_client = push_client
        self._survey_scheduler_enabled = survey_scheduler_enabled
        self._survey_interval_seconds = survey_interval_seconds
        self._stop_event = asyncio.Event()
        self._tasks: list[asyncio.Task[None]] = []
        self.last_heartbeat_at: datetime = datetime.now(UTC)

    async def start(self) -> None:
        """Start background worker loops tracked for graceful shutdown."""
        self._stop_event.clear()
        self.last_heartbeat_at = datetime.now(UTC)
        self._tasks = [
            asyncio.create_task(self._run_outbox_loop(), name="push_outbox_worker"),
            asyncio.create_task(self._run_finalizer_loop(), name="question_finalizer_worker"),
        ]
        if self._survey_scheduler_enabled:
            self._tasks.append(
                asyncio.create_task(self._run_random_survey_loop(), name="random_survey_scheduler")
            )

    async def stop(self) -> None:
        """Signal shutdown and drain all running worker tasks cleanly."""
        self._stop_event.set()
        for worker_task in self._tasks:
            worker_task.cancel()
        for worker_task in self._tasks:
            with suppress(asyncio.CancelledError):
                await worker_task
        self._tasks.clear()

    async def process_outbox_once(self) -> int:
        """Claim and deliver a single batch of queued push notifications."""
        async with self._session_factory() as session, session.begin():
            batch = await claim_due_outbox_batch(session, batch_size=25)
            for outbox_entry in batch:
                await self._deliver_single_outbox(session, outbox_entry)
        self.last_heartbeat_at = datetime.now(UTC)
        return len(batch)

    async def run_random_survey_cycle(self) -> int:
        """Select a stale corridor and enqueue randomized analytical surveys."""
        async with self._session_factory() as session, session.begin():
            stale_corridors = await find_stale_corridors(session, limit=3)
            if not stale_corridors:
                return 0
            chosen_corridor = random.choice(stale_corridors)
            return await enqueue_random_analytical_survey(session, chosen_corridor)

    async def _deliver_single_outbox(
        self,
        session: AsyncSession,
        outbox_entry: PushOutboxRecord,
    ) -> None:
        device_record = await session.get(AnonymousDeviceRecord, outbox_entry.device_id)
        if not _has_push_target(device_record):
            await schedule_outbox_retry(
                session,
                outbox_entry.outbox_id,
                error_detail="Missing device push subscription",
                is_permanent=True,
            )
            return
        assert device_record is not None
        assert device_record.push_endpoint and device_record.push_p256dh and device_record.push_auth
        target = PushSubscriptionTarget(
            endpoint=device_record.push_endpoint,
            p256dh=device_record.push_p256dh,
            auth=device_record.push_auth,
        )
        delivery = await self._push_client.send_notification(
            target,
            outbox_entry.payload_json,
            topic=outbox_entry.topic,
            ttl_seconds=outbox_entry.ttl_seconds,
        )
        await _record_delivery_outcome(session, outbox_entry, delivery.outcome, delivery.detail)

    async def _run_outbox_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await self.process_outbox_once()
            except asyncio.CancelledError:
                raise
            except Exception as loop_error:
                LOGGER.exception("push_outbox_cycle_failed", error_detail=str(loop_error))
            await _interruptible_sleep(self._stop_event, 2.0)

    async def _run_finalizer_loop(self) -> None:
        while not self._stop_event.is_set():
            await self._finalize_questions_once()
            await _interruptible_sleep(self._stop_event, 10.0)

    async def _finalize_questions_once(self) -> None:
        try:
            async with self._session_factory() as session, session.begin():
                await finalize_ready_questions(session)
            self.last_heartbeat_at = datetime.now(UTC)
        except asyncio.CancelledError:
            raise
        except Exception as loop_error:
            LOGGER.exception("question_finalizer_failed", error_detail=str(loop_error))

    async def _run_random_survey_loop(self) -> None:
        while not self._stop_event.is_set():
            jitter_seconds = random.uniform(
                self._survey_interval_seconds * 0.75,
                self._survey_interval_seconds * 1.35,
            )
            await _interruptible_sleep(self._stop_event, jitter_seconds)
            if self._stop_event.is_set():
                return
            try:
                await self.run_random_survey_cycle()
            except asyncio.CancelledError:
                raise
            except Exception as loop_error:
                LOGGER.exception("random_survey_cycle_failed", error_detail=str(loop_error))


def _has_push_target(device_record: AnonymousDeviceRecord | None) -> bool:
    if device_record is None:
        return False
    return bool(
        device_record.push_endpoint and device_record.push_p256dh and device_record.push_auth
    )


async def _record_delivery_outcome(
    session: AsyncSession,
    outbox_entry: PushOutboxRecord,
    outcome: PushOutcome,
    detail: str,
) -> None:
    if outcome == PushOutcome.SENT:
        await mark_outbox_sent(session, outbox_entry.outbox_id)
        return
    if outcome == PushOutcome.EXPIRED_SUBSCRIPTION:
        await clear_expired_push_subscription(session, outbox_entry.device_id)
        await schedule_outbox_retry(
            session, outbox_entry.outbox_id, error_detail=detail, is_permanent=True
        )
        return
    await schedule_outbox_retry(
        session,
        outbox_entry.outbox_id,
        error_detail=detail,
        is_permanent=(outcome == PushOutcome.PERMANENT_ERROR),
    )


async def _interruptible_sleep(stop_event: asyncio.Event, delay_seconds: float) -> None:
    with suppress(TimeoutError):
        await asyncio.wait_for(stop_event.wait(), timeout=delay_seconds)
