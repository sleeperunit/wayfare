"""Repository for Ask Tfare questions and MAD-filtered response finalization."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from wayfare.domain.fare_analyzer import analyze_fare_observations
from wayfare.domain.models import (
    FareObservation,
    FareSummary,
    QuestionStatus,
    SurveyKind,
    TripCondition,
    VehicleMode,
)
from wayfare.domain.survey_targeting import (
    SurveyTargetQuery,
    expand_target_h3_cells,
    select_survey_recipients,
)
from wayfare.infrastructure.orm_models import (
    FareQuestionRecord,
    PushOutboxRecord,
    StopZoneRecord,
    SurveyDispatchRecord,
    SurveyResponseRecord,
)
from wayfare.infrastructure.repositories.corridor_matching import (
    match_or_create_corridor_by_labels,
)
from wayfare.infrastructure.repositories.custom_stop_repository import (
    resolve_or_create_stop_zone,
)
from wayfare.infrastructure.repositories.device_repository import load_survey_candidate_profiles
from wayfare.infrastructure.repositories.outbox_repository import persist_dispatches_and_outbox


@dataclass(frozen=True, slots=True)
class QuestionCreateCommand:
    """Validated inputs to create and fan out a live Ask Tfare question."""

    idempotency_key: str
    asker_device_id: UUID
    pack_id: str
    origin_label: str
    destination_label: str
    origin_coords: tuple[float, float]
    destination_coords: tuple[float, float]
    target_zone_slugs: list[str]
    currency_code: str = "NGN"
    max_recipients: int = 12
    question_ttl_minutes: int = 20


async def create_fare_question_with_dispatches(
    session: AsyncSession,
    command: QuestionCreateCommand,
    *,
    reference_time: datetime | None = None,
) -> tuple[FareQuestionRecord, int, bool]:
    """Create a live Ask Tfare question and enqueue geo-targeted Push micro-surveys."""
    existing = await _find_question_by_idempotency(session, command.idempotency_key)
    if existing is not None:
        return existing, len(existing.dispatches), True
    stop_slugs = await _ensure_question_stops_persisted(session, command)
    anchor_time = reference_time or datetime.now(UTC)
    target_cells = sorted(
        expand_target_h3_cells(*command.origin_coords, *command.destination_coords)
    )
    question = _build_question_row(command, target_cells, anchor_time)
    # Replies can arrive after another stop with the same display name is added.
    question.analysis_json = {"origin_slug": stop_slugs[0], "destination_slug": stop_slugs[1]}
    session.add(question)
    await session.flush()
    dispatched_count = await _fan_out_question_surveys(
        session, question, command, target_cells, anchor_time
    )
    return question, dispatched_count, False


async def get_question_with_responses(
    session: AsyncSession,
    question_id: UUID,
) -> FareQuestionRecord | None:
    """Eagerly load a fare question with all dispatches and submitted responses."""
    stmt = (
        select(FareQuestionRecord)
        .where(FareQuestionRecord.question_id == question_id)
        .options(
            selectinload(FareQuestionRecord.dispatches).selectinload(SurveyDispatchRecord.response)
        )
        .execution_options(populate_existing=True)
    )
    return await session.scalar(stmt)


def compute_live_question_summary(question: FareQuestionRecord) -> FareSummary | None:
    """Compute a live FareSummary whenever at least one valid reply exists."""
    valid_responses = _extract_valid_responses(question)
    if not valid_responses:
        return None
    return _analyze_question_responses(valid_responses, datetime.now(UTC))


async def maybe_finalize_question(
    session: AsyncSession,
    question_id: UUID,
    *,
    reference_time: datetime | None = None,
    force_on_expiry: bool = False,
) -> FareQuestionRecord | None:
    """Analyze question replies and enqueue asker push once threshold or deadline hits."""
    anchor_time = reference_time or datetime.now(UTC)
    question = await get_question_with_responses(session, question_id)
    if question is None or question.status != QuestionStatus.OPEN.value:
        return question
    valid_responses = _extract_valid_responses(question)
    is_expired = question.expires_at <= anchor_time
    should_finalize = (
        len(valid_responses) >= question.target_response_count or force_on_expiry or is_expired
    )
    if not should_finalize:
        return question
    if not valid_responses:
        question.status = QuestionStatus.EXPIRED.value
        return question
    summary = _analyze_question_responses(valid_responses, anchor_time)
    _apply_analyzed_summary(question, summary, anchor_time)
    await sync_question_fare_to_corridor(session, question, summary)
    _enqueue_asker_notification(session, question, summary)
    return question


async def sync_question_fare_to_corridor(
    session: AsyncSession,
    question: FareQuestionRecord,
    summary: FareSummary,
) -> None:
    """Propagate community Q&A fare answers onto the matching transit corridor."""
    if summary.sample_count < 1 or summary.median_fare <= 0:
        return
    context = question.analysis_json or {}
    origin = context.get("origin_slug", question.origin_label)
    destination = context.get("destination_slug", question.destination_label)
    if not isinstance(origin, str) or not isinstance(destination, str):
        return
    dominant_mode = next(iter(summary.mode_medians.keys()), VehicleMode.BUS.value)
    corridor = await match_or_create_corridor_by_labels(
        session,
        origin_label=origin,
        destination_label=destination,
        vehicle_mode=dominant_mode,
        fare_amount=summary.median_fare,
    )
    if corridor is None:
        return
    corridor.off_peak_fare_min = summary.p25_fare
    corridor.off_peak_fare_max = summary.median_fare
    corridor.peak_fare_min = summary.median_fare
    corridor.peak_fare_max = max(summary.median_fare, summary.p75_fare)
    corridor.confidence_score = max(corridor.confidence_score, summary.confidence_score)
    if corridor.verification_status == "seeded":
        corridor.verification_status = "crowdsourced"
    corridor.updated_at = datetime.now(UTC)


async def finalize_ready_questions(
    session: AsyncSession,
    *,
    reference_time: datetime | None = None,
) -> int:
    """Finalize any open questions that hit target response count or expiry deadline."""
    anchor_time = reference_time or datetime.now(UTC)
    stmt = (
        select(FareQuestionRecord.question_id)
        .where(FareQuestionRecord.status == QuestionStatus.OPEN.value)
        .limit(50)
    )
    open_ids = list((await session.scalars(stmt)).all())
    finalized_count = 0
    for question_id in open_ids:
        updated = await maybe_finalize_question(session, question_id, reference_time=anchor_time)
        if updated is not None and updated.status != QuestionStatus.OPEN.value:
            finalized_count += 1
    return finalized_count


async def _ensure_question_stops_persisted(
    session: AsyncSession,
    command: QuestionCreateCommand,
) -> tuple[str | None, str | None]:
    stop_rows = list((await session.scalars(select(StopZoneRecord))).all())
    origin_lon_lat = (command.origin_coords[1], command.origin_coords[0])
    destination_lon_lat = (command.destination_coords[1], command.destination_coords[0])
    origin = await resolve_or_create_stop_zone(
        session, stop_rows, command.origin_label, origin_lon_lat
    )
    destination = await resolve_or_create_stop_zone(
        session, stop_rows, command.destination_label, destination_lon_lat
    )
    return (origin.slug if origin else None, destination.slug if destination else None)


def _build_question_row(
    command: QuestionCreateCommand,
    target_cells: list[str],
    anchor_time: datetime,
) -> FareQuestionRecord:
    return FareQuestionRecord(
        idempotency_key=command.idempotency_key,
        asker_device_id=command.asker_device_id,
        pack_id=command.pack_id,
        origin_label=command.origin_label,
        destination_label=command.destination_label,
        target_h3_cells=target_cells,
        status=QuestionStatus.OPEN.value,
        target_response_count=3,
        expires_at=anchor_time + timedelta(minutes=command.question_ttl_minutes),
    )


async def _find_question_by_idempotency(
    session: AsyncSession,
    idempotency_key: str,
) -> FareQuestionRecord | None:
    stmt = (
        select(FareQuestionRecord)
        .where(FareQuestionRecord.idempotency_key == idempotency_key)
        .options(selectinload(FareQuestionRecord.dispatches))
    )
    return await session.scalar(stmt)


async def _fan_out_question_surveys(
    session: AsyncSession,
    question: FareQuestionRecord,
    command: QuestionCreateCommand,
    target_cells: list[str],
    anchor_time: datetime,
) -> int:
    candidates = await load_survey_candidate_profiles(
        session,
        target_h3_cells=target_cells,
        target_zone_slugs=command.target_zone_slugs,
        reference_time=anchor_time,
    )
    selected = select_survey_recipients(
        SurveyTargetQuery(
            origin_latitude=command.origin_coords[0],
            origin_longitude=command.origin_coords[1],
            destination_latitude=command.destination_coords[0],
            destination_longitude=command.destination_coords[1],
            target_zone_slugs=frozenset(command.target_zone_slugs),
            asker_device_id=str(question.asker_device_id),
            survey_kind=SurveyKind.LIVE_QUESTION,
        ),
        candidates,
        reference_time=anchor_time,
        max_recipients=command.max_recipients,
    )
    return await persist_dispatches_and_outbox(
        session=session,
        recipients=selected,
        survey_kind=SurveyKind.LIVE_QUESTION,
        question_id=question.question_id,
        corridor_id=None,
        origin_label=question.origin_label,
        destination_label=question.destination_label,
        currency_code=command.currency_code,
        anchor_time=anchor_time,
        ttl_minutes=20,
    )


def _extract_valid_responses(question: FareQuestionRecord) -> list[SurveyResponseRecord]:
    responses: list[SurveyResponseRecord] = []
    for dispatch in question.dispatches:
        if dispatch.response is not None and not dispatch.response.is_skipped:
            responses.append(dispatch.response)
    return responses


def _analyze_question_responses(
    responses: list[SurveyResponseRecord],
    anchor_time: datetime,
) -> FareSummary:
    observations = [
        FareObservation(
            fare_amount=response.fare_amount or 0,
            vehicle_mode=VehicleMode(response.vehicle_mode or VehicleMode.BUS.value),
            condition=TripCondition(response.condition),
            observed_at=response.created_at,
            landmark_tip=response.landmark_tip,
        )
        for response in responses
        if response.fare_amount is not None and response.fare_amount > 0
    ]
    return analyze_fare_observations(
        observations,
        currency_code="NGN",
        reference_time=anchor_time,
        half_life_hours=2.0,
    )


def _apply_analyzed_summary(
    question: FareQuestionRecord,
    summary: FareSummary,
    anchor_time: datetime,
) -> None:
    summary_dict = asdict(summary)
    summary_dict["dominant_conditions"] = [
        condition_entry.value for condition_entry in summary.dominant_conditions
    ]
    summary_dict["landmark_tips"] = list(summary.landmark_tips)
    question.analysis_json = {**(question.analysis_json or {}), **summary_dict}
    question.status = QuestionStatus.ANALYZED.value
    question.asker_notified_at = anchor_time


def _enqueue_asker_notification(
    session: AsyncSession,
    question: FareQuestionRecord,
    summary: FareSummary,
) -> None:
    session.add(
        PushOutboxRecord(
            device_id=question.asker_device_id,
            topic=f"answer-{question.question_id.hex[:12]}",
            ttl_seconds=3600,
            payload_json={
                "kind": "question_answered",
                "question_id": str(question.question_id),
                "origin_label": question.origin_label,
                "destination_label": question.destination_label,
                "title": f"Tfare Update: {question.origin_label} -> {question.destination_label}",
                "body": (
                    f"Median {summary.currency_code} {summary.median_fare} "
                    f"(range {summary.min_fare}-{summary.max_fare}, "
                    f"{summary.sample_count} commuter reports)."
                ),
                "url": f"/questions/{question.question_id}",
            },
        )
    )
