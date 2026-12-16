"""Tests for geo-targeted H3 recipient selection, quiet hours, and fatigue caps."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import h3

from wayfare.domain.models import SurveyDeviceProfile, SurveyKind
from wayfare.domain.survey_targeting import (
    SurveyTargetQuery,
    is_within_quiet_hours,
    select_survey_recipients,
)


def _make_profile(
    device_id: str,
    *,
    h3_cells: frozenset[str] = frozenset(),
    zone_slugs: frozenset[str] = frozenset(),
    daily_qa_count: int = 0,
    weekly_random_count: int = 0,
    weekly_survey_cap: int = 2,
    is_surveys_paused: bool = False,
    has_push_subscription: bool = True,
    last_surveyed_at: datetime | None = None,
) -> SurveyDeviceProfile:
    return SurveyDeviceProfile(
        device_id=device_id,
        recent_h3_cells=h3_cells,
        commute_zone_slugs=zone_slugs,
        timezone="Africa/Lagos",
        quiet_hours_start="21:30",
        quiet_hours_end="06:30",
        daily_qa_count=daily_qa_count,
        weekly_random_count=weekly_random_count,
        weekly_survey_cap=weekly_survey_cap,
        is_surveys_paused=is_surveys_paused,
        has_push_subscription=has_push_subscription,
        last_surveyed_at=last_surveyed_at,
    )


def test_should_handle_midnight_spanning_quiet_hours_correctly() -> None:
    # Arrange / Act / Assert
    assert is_within_quiet_hours(datetime(2026, 12, 14, 22, 15, tzinfo=UTC), "21:30", "06:30")
    assert is_within_quiet_hours(datetime(2026, 12, 14, 5, 45, tzinfo=UTC), "21:30", "06:30")
    assert not is_within_quiet_hours(datetime(2026, 12, 14, 14, 0, tzinfo=UTC), "21:30", "06:30")


def test_should_filter_out_asker_capped_paused_quiet_and_far_devices() -> None:
    # Arrange
    daytime_utc = datetime(2026, 12, 14, 13, 0, tzinfo=UTC)  # 14:00 WAT (active day)
    rumuokoro_cell = h3.latlng_to_cell(4.8669, 6.9998, 8)
    far_lagos_cell = h3.latlng_to_cell(6.5244, 3.3792, 8)
    query = SurveyTargetQuery(
        origin_latitude=4.8669,
        origin_longitude=6.9998,
        destination_latitude=4.8118,
        destination_longitude=7.0056,
        target_zone_slugs=frozenset({"rumuokoro", "waterlines"}),
        asker_device_id="asker-device",
        survey_kind=SurveyKind.LIVE_QUESTION,
    )
    candidates = [
        _make_profile("asker-device", h3_cells=frozenset({rumuokoro_cell})),
        _make_profile("eligible-h3", h3_cells=frozenset({rumuokoro_cell})),
        _make_profile("eligible-zone", zone_slugs=frozenset({"waterlines"})),
        _make_profile("daily-capped", h3_cells=frozenset({rumuokoro_cell}), daily_qa_count=3),
        _make_profile(
            "recent-cooldown",
            h3_cells=frozenset({rumuokoro_cell}),
            last_surveyed_at=daytime_utc - timedelta(hours=1),
        ),
        _make_profile("paused-user", h3_cells=frozenset({rumuokoro_cell}), is_surveys_paused=True),
        _make_profile("far-away", h3_cells=frozenset({far_lagos_cell})),
    ]

    # Act
    selected = select_survey_recipients(
        query, candidates, reference_time=daytime_utc, random_seed=7
    )
    selected_ids = {profile.device_id for profile in selected}

    # Assert
    assert selected_ids == {"eligible-h3", "eligible-zone"}


def test_should_suppress_all_candidates_during_local_quiet_hours() -> None:
    # Arrange
    night_utc = datetime(2026, 12, 14, 22, 0, tzinfo=UTC)  # 23:00 WAT
    isi_gate_cell = h3.latlng_to_cell(5.5262, 7.4896, 8)
    query = SurveyTargetQuery(
        origin_latitude=5.5262,
        origin_longitude=7.4896,
        destination_latitude=5.4803,
        destination_longitude=7.5435,
        target_zone_slugs=frozenset({"isi-gate"}),
        asker_device_id=None,
        survey_kind=SurveyKind.RANDOM_ANALYTICAL,
    )
    candidates = [_make_profile("umuahia-commuter", h3_cells=frozenset({isi_gate_cell}))]

    # Act
    selected = select_survey_recipients(query, candidates, reference_time=night_utc)

    # Assert
    assert selected == []
