"""Repository for anonymous device profiles, H3 presence, and survey eligibility."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import Select, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.models import SurveyDeviceProfile, SurveyKind
from wayfare.infrastructure.orm_models import AnonymousDeviceRecord, SurveyDispatchRecord


async def register_anonymous_device(
    session: AsyncSession,
    *,
    public_key_pem: str,
    timezone: str,
    quiet_hours_start: str,
    quiet_hours_end: str,
    weekly_survey_cap: int,
) -> AnonymousDeviceRecord:
    """Persist a newly generated anonymous device identity."""
    device_record = AnonymousDeviceRecord(
        public_key_pem=public_key_pem,
        timezone=timezone,
        quiet_hours_start=quiet_hours_start,
        quiet_hours_end=quiet_hours_end,
        weekly_survey_cap=weekly_survey_cap,
    )
    session.add(device_record)
    await session.flush()
    return device_record


async def get_device_by_id(
    session: AsyncSession,
    device_id: UUID,
) -> AnonymousDeviceRecord | None:
    """Fetch an anonymous device record by UUID."""
    return await session.get(AnonymousDeviceRecord, device_id)


async def update_device_presence(
    session: AsyncSession,
    device_record: AnonymousDeviceRecord,
    *,
    recent_h3_cells: list[str] | None = None,
    commute_zone_slugs: list[str] | None = None,
    push_endpoint: str | None = None,
    push_p256dh: str | None = None,
    push_auth: str | None = None,
    clear_push_subscription: bool = False,
    quiet_hours_start: str | None = None,
    quiet_hours_end: str | None = None,
    weekly_survey_cap: int | None = None,
    is_surveys_paused: bool | None = None,
) -> AnonymousDeviceRecord:
    """Update coarse H3 presence, commute zones, push keys, and survey preferences."""
    if recent_h3_cells is not None:
        device_record.recent_h3_cells = recent_h3_cells[:32]
    if commute_zone_slugs is not None:
        device_record.commute_zone_slugs = commute_zone_slugs[:24]
    _apply_push_updates(
        device_record,
        push_endpoint=push_endpoint,
        push_p256dh=push_p256dh,
        push_auth=push_auth,
        clear_push_subscription=clear_push_subscription,
    )
    _apply_preference_updates(
        device_record,
        quiet_hours_start=quiet_hours_start,
        quiet_hours_end=quiet_hours_end,
        weekly_survey_cap=weekly_survey_cap,
        is_surveys_paused=is_surveys_paused,
    )
    await session.flush()
    return device_record


async def clear_expired_push_subscription(session: AsyncSession, device_id: UUID) -> None:
    """Remove stale Web Push endpoint keys after a 404 or 410 relay response."""
    device_record = await session.get(AnonymousDeviceRecord, device_id)
    if device_record is None:
        return
    device_record.push_endpoint = None
    device_record.push_p256dh = None
    device_record.push_auth = None


async def load_survey_candidate_profiles(
    session: AsyncSession,
    *,
    target_h3_cells: list[str],
    target_zone_slugs: list[str],
    reference_time: datetime | None = None,
) -> list[SurveyDeviceProfile]:
    """Load push-enabled anonymous devices overlapping target cells or commute zones."""
    anchor_time = reference_time or datetime.now(UTC)
    candidates_query = _candidate_device_query(target_h3_cells, target_zone_slugs)
    devices = (await session.scalars(candidates_query)).all()
    if not devices:
        return []
    device_ids = [device.device_id for device in devices]
    daily_counts, weekly_counts = await _load_dispatch_counts(session, device_ids, anchor_time)
    return [
        _to_domain_profile(
            device,
            daily_qa_count=daily_counts.get(device.device_id, 0),
            weekly_random_count=weekly_counts.get(device.device_id, 0),
        )
        for device in devices
    ]


def _apply_push_updates(
    device_record: AnonymousDeviceRecord,
    *,
    push_endpoint: str | None,
    push_p256dh: str | None,
    push_auth: str | None,
    clear_push_subscription: bool,
) -> None:
    if clear_push_subscription:
        device_record.push_endpoint = None
        device_record.push_p256dh = None
        device_record.push_auth = None
        return
    if push_endpoint and push_p256dh and push_auth:
        device_record.push_endpoint = push_endpoint
        device_record.push_p256dh = push_p256dh
        device_record.push_auth = push_auth


def _apply_preference_updates(
    device_record: AnonymousDeviceRecord,
    *,
    quiet_hours_start: str | None,
    quiet_hours_end: str | None,
    weekly_survey_cap: int | None,
    is_surveys_paused: bool | None,
) -> None:
    if quiet_hours_start is not None:
        device_record.quiet_hours_start = quiet_hours_start
    if quiet_hours_end is not None:
        device_record.quiet_hours_end = quiet_hours_end
    if weekly_survey_cap is not None:
        device_record.weekly_survey_cap = weekly_survey_cap
    if is_surveys_paused is not None:
        device_record.is_surveys_paused = is_surveys_paused


def _candidate_device_query(
    target_h3_cells: list[str],
    target_zone_slugs: list[str],
) -> Select[AnonymousDeviceRecord]:
    overlap_clauses = []
    if target_h3_cells:
        overlap_clauses.append(AnonymousDeviceRecord.recent_h3_cells.overlap(target_h3_cells))
    if target_zone_slugs:
        overlap_clauses.append(AnonymousDeviceRecord.commute_zone_slugs.overlap(target_zone_slugs))
    query = select(AnonymousDeviceRecord).where(
        AnonymousDeviceRecord.push_endpoint.is_not(None),
        AnonymousDeviceRecord.is_surveys_paused.is_(False),
    )
    if overlap_clauses:
        query = query.where(or_(*overlap_clauses))
    return query.limit(200)


async def _load_dispatch_counts(
    session: AsyncSession,
    device_ids: list[UUID],
    anchor_time: datetime,
) -> tuple[dict[UUID, int], dict[UUID, int]]:
    day_cutoff = anchor_time - timedelta(hours=24)
    week_cutoff = anchor_time - timedelta(days=7)
    daily_stmt = (
        select(SurveyDispatchRecord.target_device_id, func.count())
        .where(
            SurveyDispatchRecord.target_device_id.in_(device_ids),
            SurveyDispatchRecord.survey_kind == SurveyKind.LIVE_QUESTION.value,
            SurveyDispatchRecord.created_at >= day_cutoff,
        )
        .group_by(SurveyDispatchRecord.target_device_id)
    )
    weekly_stmt = (
        select(SurveyDispatchRecord.target_device_id, func.count())
        .where(
            SurveyDispatchRecord.target_device_id.in_(device_ids),
            SurveyDispatchRecord.survey_kind == SurveyKind.RANDOM_ANALYTICAL.value,
            SurveyDispatchRecord.created_at >= week_cutoff,
        )
        .group_by(SurveyDispatchRecord.target_device_id)
    )
    daily_counts = dict((await session.execute(daily_stmt)).all())
    weekly_counts = dict((await session.execute(weekly_stmt)).all())
    return (
        {device_uuid: int(count) for device_uuid, count in daily_counts.items()},
        {device_uuid: int(count) for device_uuid, count in weekly_counts.items()},
    )


def _to_domain_profile(
    device_record: AnonymousDeviceRecord,
    *,
    daily_qa_count: int,
    weekly_random_count: int,
) -> SurveyDeviceProfile:
    return SurveyDeviceProfile(
        device_id=str(device_record.device_id),
        recent_h3_cells=frozenset(device_record.recent_h3_cells),
        commute_zone_slugs=frozenset(device_record.commute_zone_slugs),
        timezone=device_record.timezone,
        quiet_hours_start=device_record.quiet_hours_start,
        quiet_hours_end=device_record.quiet_hours_end,
        daily_qa_count=daily_qa_count,
        weekly_random_count=weekly_random_count,
        weekly_survey_cap=device_record.weekly_survey_cap,
        is_surveys_paused=device_record.is_surveys_paused,
        has_push_subscription=bool(
            device_record.push_endpoint and device_record.push_p256dh and device_record.push_auth
        ),
        last_surveyed_at=device_record.last_surveyed_at,
    )
