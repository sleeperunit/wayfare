"""Geo-targeted anonymous survey candidate selection with anti-fatigue guards."""

from __future__ import annotations

import random
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import h3

from wayfare.domain.models import SurveyDeviceProfile, SurveyKind

DEFAULT_MAX_RECIPIENTS = 12
DEFAULT_COOLDOWN_HOURS = 4.0
DEFAULT_DAILY_QA_CAP = 3


@dataclass(frozen=True, slots=True)
class SurveyTargetQuery:
    """Geographic and identity context for selecting anonymous survey recipients."""

    origin_latitude: float
    origin_longitude: float
    destination_latitude: float
    destination_longitude: float
    target_zone_slugs: frozenset[str]
    asker_device_id: str | None
    survey_kind: SurveyKind


def expand_target_h3_cells(
    origin_latitude: float,
    origin_longitude: float,
    destination_latitude: float,
    destination_longitude: float,
) -> frozenset[str]:
    """Build res-7 and res-8 H3 k-ring coverage along origin, midpoint, and destination.

    Args:
        origin_latitude: Route origin latitude.
        origin_longitude: Route origin longitude.
        destination_latitude: Route destination latitude.
        destination_longitude: Route destination longitude.

    Returns:
        Frozenset of coarse res-7 and neighborhood res-8 H3 cell identifiers.
    """
    midpoint_lat = (origin_latitude + destination_latitude) / 2.0
    midpoint_lon = (origin_longitude + destination_longitude) / 2.0
    anchors = (
        (origin_latitude, origin_longitude),
        (midpoint_lat, midpoint_lon),
        (destination_latitude, destination_longitude),
    )
    cells: set[str] = set()
    for lat_value, lon_value in anchors:
        cells.update(h3.grid_disk(h3.latlng_to_cell(lat_value, lon_value, 8), 1))
        cells.update(h3.grid_disk(h3.latlng_to_cell(lat_value, lon_value, 7), 1))
    return frozenset(cells)


def is_within_quiet_hours(
    local_timestamp: datetime,
    quiet_start: str,
    quiet_end: str,
) -> bool:
    """Evaluate whether a local timestamp falls inside a HH:MM quiet-hours window.

    Handles both same-day windows (08:00-12:00) and midnight wrap-around windows
    such as 21:30-06:30.

    Args:
        local_timestamp: Timezone-aware local datetime for the candidate device.
        quiet_start: Window start in 24-hour HH:MM format.
        quiet_end: Window end in 24-hour HH:MM format.

    Returns:
        True when notifications should be suppressed for this device.
    """
    current_minutes = local_timestamp.hour * 60 + local_timestamp.minute
    start_minutes = _parse_clock_minutes(quiet_start)
    end_minutes = _parse_clock_minutes(quiet_end)
    if start_minutes == end_minutes:
        return False
    if start_minutes < end_minutes:
        return start_minutes <= current_minutes < end_minutes
    return current_minutes >= start_minutes or current_minutes < end_minutes


def select_survey_recipients(
    query: SurveyTargetQuery,
    candidates: Sequence[SurveyDeviceProfile],
    *,
    reference_time: datetime | None = None,
    max_recipients: int = DEFAULT_MAX_RECIPIENTS,
    cooldown_hours: float = DEFAULT_COOLDOWN_HOURS,
    daily_qa_cap: int = DEFAULT_DAILY_QA_CAP,
    random_seed: int | None = None,
) -> list[SurveyDeviceProfile]:
    """Select eligible anonymous devices matching area overlap and fatigue limits."""
    anchor_time = reference_time or datetime.now(UTC)
    target_cells = expand_target_h3_cells(
        query.origin_latitude,
        query.origin_longitude,
        query.destination_latitude,
        query.destination_longitude,
    )
    rng = random.Random(random_seed)
    scored_candidates: list[tuple[float, SurveyDeviceProfile]] = []
    for profile in candidates:
        match_score = _score_if_eligible(
            profile=profile,
            query=query,
            target_cells=target_cells,
            anchor_time=anchor_time,
            cooldown_hours=cooldown_hours,
            daily_qa_cap=daily_qa_cap,
        )
        if match_score is not None:
            scored_candidates.append((match_score + rng.uniform(0.0, 0.75), profile))
    scored_candidates.sort(key=lambda pair: pair[0], reverse=True)
    return [pair[1] for pair in scored_candidates[:max_recipients]]


def _score_if_eligible(
    *,
    profile: SurveyDeviceProfile,
    query: SurveyTargetQuery,
    target_cells: frozenset[str],
    anchor_time: datetime,
    cooldown_hours: float,
    daily_qa_cap: int,
) -> float | None:
    if not _passes_identity_and_budget(profile, query, daily_qa_cap):
        return None
    if not _passes_cooldown_and_quiet_hours(profile, anchor_time, cooldown_hours):
        return None
    h3_overlap = len(profile.recent_h3_cells & target_cells)
    zone_overlap = len(profile.commute_zone_slugs & query.target_zone_slugs)
    if h3_overlap == 0 and zone_overlap == 0:
        return None
    return float(h3_overlap * 2 + zone_overlap)


def _passes_identity_and_budget(
    profile: SurveyDeviceProfile,
    query: SurveyTargetQuery,
    daily_qa_cap: int,
) -> bool:
    if not profile.has_push_subscription or profile.is_surveys_paused:
        return False
    if query.asker_device_id is not None and profile.device_id == query.asker_device_id:
        return False
    if query.survey_kind == SurveyKind.LIVE_QUESTION:
        return profile.daily_qa_count < daily_qa_cap
    return profile.weekly_survey_cap > 0 and profile.weekly_random_count < profile.weekly_survey_cap


def _passes_cooldown_and_quiet_hours(
    profile: SurveyDeviceProfile,
    anchor_time: datetime,
    cooldown_hours: float,
) -> bool:
    if profile.last_surveyed_at is not None:
        elapsed_hours = (anchor_time - profile.last_surveyed_at).total_seconds() / 3600.0
        if elapsed_hours < cooldown_hours:
            return False
    local_time = _to_local_time(anchor_time, profile.timezone)
    return not is_within_quiet_hours(local_time, profile.quiet_hours_start, profile.quiet_hours_end)


def _to_local_time(utc_time: datetime, timezone_name: str) -> datetime:
    try:
        zone = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError:
        zone = ZoneInfo("UTC")
    aware_utc = utc_time if utc_time.tzinfo else utc_time.replace(tzinfo=UTC)
    return aware_utc.astimezone(zone)


def _parse_clock_minutes(clock_value: str) -> int:
    hours_text, minutes_text = clock_value.split(":", 1)
    return int(hours_text) * 60 + int(minutes_text)
