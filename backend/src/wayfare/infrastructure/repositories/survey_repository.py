"""Repository for micro-survey dispatches, responses, and stale corridor sampling."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID

from geoalchemy2.shape import to_shape
from shapely.geometry import Point
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload, selectinload

from wayfare.domain.exceptions import SurveyExpiredError, SurveyNotFoundError
from wayfare.domain.models import SurveyKind, TripCondition, VehicleMode
from wayfare.domain.survey_targeting import SurveyTargetQuery, select_survey_recipients
from wayfare.infrastructure.orm_models import (
    CorridorRecord,
    FareQuestionRecord,
    SurveyDispatchRecord,
    SurveyResponseRecord,
)
from wayfare.infrastructure.repositories.device_repository import load_survey_candidate_profiles
from wayfare.infrastructure.repositories.outbox_repository import persist_dispatches_and_outbox
from wayfare.infrastructure.repositories.question_repository import maybe_finalize_question


async def list_pending_surveys_for_device(
    session: AsyncSession,
    device_id: UUID,
    *,
    reference_time: datetime | None = None,
) -> list[SurveyDispatchRecord]:
    """List unexpired survey dispatches awaiting a response from this device."""
    anchor_time = reference_time or datetime.now(UTC)
    stmt = (
        select(SurveyDispatchRecord)
        .where(
            SurveyDispatchRecord.target_device_id == device_id,
            SurveyDispatchRecord.delivery_status.in_(("pending", "sent")),
            SurveyDispatchRecord.expires_at > anchor_time,
        )
        .order_by(SurveyDispatchRecord.created_at.desc())
        .limit(10)
    )
    return list((await session.scalars(stmt)).all())


async def get_dispatch_for_device(
    session: AsyncSession,
    dispatch_id: UUID,
    device_id: UUID,
) -> SurveyDispatchRecord | None:
    """Load a specific dispatch ensuring it belongs to the requesting anonymous device."""
    stmt = (
        select(SurveyDispatchRecord)
        .where(
            SurveyDispatchRecord.dispatch_id == dispatch_id,
            SurveyDispatchRecord.target_device_id == device_id,
        )
        .options(selectinload(SurveyDispatchRecord.response))
    )
    return await session.scalar(stmt)


async def submit_survey_response(
    session: AsyncSession,
    *,
    dispatch_id: UUID,
    device_id: UUID,
    fare_amount: int | None,
    vehicle_mode: VehicleMode | None,
    condition: TripCondition,
    landmark_tip: str | None,
    is_skipped: bool,
    reference_time: datetime | None = None,
) -> tuple[SurveyResponseRecord, FareQuestionRecord | None]:
    """Persist a 5-second micro-survey answer and trigger analysis if threshold met."""
    anchor_time = reference_time or datetime.now(UTC)
    dispatch = await get_dispatch_for_device(session, dispatch_id, device_id)
    _validate_dispatch_submittable(dispatch, anchor_time)
    assert dispatch is not None
    response_record = SurveyResponseRecord(
        dispatch_id=dispatch.dispatch_id,
        device_id=device_id,
        fare_amount=None if is_skipped else fare_amount,
        vehicle_mode=None if is_skipped or vehicle_mode is None else vehicle_mode.value,
        condition=condition.value,
        landmark_tip=landmark_tip,
        is_skipped=is_skipped,
    )
    session.add(response_record)
    dispatch.response = response_record
    dispatch.delivery_status = "skipped" if is_skipped else "answered"
    dispatch.answered_at = anchor_time
    await session.flush()
    finalized_question: FareQuestionRecord | None = None
    if dispatch.question_id is not None and not is_skipped:
        finalized_question = await maybe_finalize_question(
            session, dispatch.question_id, reference_time=anchor_time
        )
    return response_record, finalized_question


async def find_stale_corridors(
    session: AsyncSession,
    limit: int = 4,
) -> list[CorridorRecord]:
    """Return lowest-confidence or oldest corridors prioritized for freshness surveys."""
    stmt = (
        select(CorridorRecord)
        .options(
            joinedload(CorridorRecord.origin_stop),
            joinedload(CorridorRecord.destination_stop),
        )
        .order_by(CorridorRecord.confidence_score.asc(), CorridorRecord.updated_at.asc())
        .limit(limit)
    )
    return list((await session.scalars(stmt)).all())


async def enqueue_random_analytical_survey(
    session: AsyncSession,
    corridor: CorridorRecord,
    *,
    max_recipients: int = 3,
    reference_time: datetime | None = None,
) -> int:
    """Dispatch randomized staleness-check surveys for an under-observed corridor."""
    anchor_time = reference_time or datetime.now(UTC)
    origin_point = to_shape(corridor.origin_stop.centroid)
    dest_point = to_shape(corridor.destination_stop.centroid)
    assert isinstance(origin_point, Point) and isinstance(dest_point, Point)
    target_zones = [corridor.origin_stop.slug, corridor.destination_stop.slug]
    candidates = await load_survey_candidate_profiles(
        session,
        target_h3_cells=list(corridor.h3_cells_res8),
        target_zone_slugs=target_zones,
        reference_time=anchor_time,
    )
    selected = select_survey_recipients(
        _random_query(origin_point, dest_point, target_zones),
        candidates,
        reference_time=anchor_time,
        max_recipients=max_recipients,
    )
    return await persist_dispatches_and_outbox(
        session=session,
        recipients=selected,
        survey_kind=SurveyKind.RANDOM_ANALYTICAL,
        question_id=None,
        corridor_id=corridor.corridor_id,
        origin_label=corridor.origin_stop.name,
        destination_label=corridor.destination_stop.name,
        currency_code="NGN",
        anchor_time=anchor_time,
        ttl_minutes=45,
    )


def _random_query(
    origin_point: Point,
    dest_point: Point,
    target_zones: list[str],
) -> SurveyTargetQuery:
    return SurveyTargetQuery(
        origin_latitude=origin_point.y,
        origin_longitude=origin_point.x,
        destination_latitude=dest_point.y,
        destination_longitude=dest_point.x,
        target_zone_slugs=frozenset(target_zones),
        asker_device_id=None,
        survey_kind=SurveyKind.RANDOM_ANALYTICAL,
    )


def _validate_dispatch_submittable(
    dispatch: SurveyDispatchRecord | None,
    anchor_time: datetime,
) -> None:
    if dispatch is None:
        raise SurveyNotFoundError("Survey dispatch not found for this device")
    if dispatch.response is not None or dispatch.delivery_status in ("answered", "skipped"):
        raise SurveyExpiredError("Survey response has already been submitted")
    if dispatch.expires_at <= anchor_time:
        raise SurveyExpiredError("Survey dispatch has expired")
