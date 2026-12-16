"""Tests for GPS privacy trimming, teleport spike filtering, and GPX parsing."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from wayfare.domain.exceptions import InvalidTraceError
from wayfare.domain.geometry_utils import haversine_meters, parse_gpx_tracks
from wayfare.domain.models import StopZoneNode, TracePoint
from wayfare.domain.privacy_trimmer import sanitize_and_trim_trace

_SAMPLES_GPX = Path(__file__).resolve().parents[3] / "packs" / "samples" / "ph_noisy_rides.gpx"


def test_should_trim_home_tails_and_drop_teleport_spike_when_parsing_sample_gpx() -> None:
    # Arrange
    gpx_xml = _SAMPLES_GPX.read_text(encoding="utf-8")
    tracks = parse_gpx_tracks(gpx_xml)
    choba_landmark = StopZoneNode(
        slug="choba-uniport",
        name="Choba / UniPort Gate",
        aliases=("choba",),
        latitude=4.8946,
        longitude=6.9096,
        boarding_hint="East-West layby",
        pack_id="ng-rivers-ph",
    )

    # Act
    cleaned = sanitize_and_trim_trace(tracks[0], public_landmarks=[choba_landmark])

    # Assert
    assert cleaned.dropped_spike_count == 1
    assert cleaned.trimmed_start_count >= 2
    assert cleaned.trimmed_end_count >= 1
    assert len(cleaned.dwell_points) >= 1
    for point in cleaned.points:
        distance_from_home = haversine_meters(4.89720, 6.90680, point.latitude, point.longitude)
        assert distance_from_home > 140.0


def test_should_raise_invalid_trace_when_fewer_than_two_valid_points_remain() -> None:
    # Arrange
    base_time = datetime(2026, 12, 14, 9, 0, tzinfo=UTC)
    short_trace = [
        TracePoint(4.8669, 6.9998, base_time, accuracy_meters=10.0),
        TracePoint(4.8670, 6.9999, base_time + timedelta(seconds=10), accuracy_meters=120.0),
    ]

    # Act / Assert
    with pytest.raises(InvalidTraceError):
        sanitize_and_trim_trace(short_trace)


def test_should_reject_entity_declarations_when_parsing_untrusted_gpx() -> None:
    # Arrange
    malicious_gpx = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "bad">]><gpx/>'

    # Act / Assert
    with pytest.raises(InvalidTraceError):
        parse_gpx_tracks(malicious_gpx)


@given(
    lat_offsets=st.lists(
        st.floats(min_value=0.002, max_value=0.005, allow_nan=False, allow_infinity=False),
        min_size=6,
        max_size=14,
    )
)
@settings(max_examples=25)
def test_should_preserve_chronological_invariants_across_generated_rides(
    lat_offsets: list[float],
) -> None:
    # Arrange
    base_time = datetime(2026, 12, 14, 10, 0, tzinfo=UTC)
    current_lat = 4.8000
    generated_points: list[TracePoint] = []
    for step_index, offset_value in enumerate(lat_offsets):
        current_lat += offset_value
        generated_points.append(
            TracePoint(
                latitude=current_lat,
                longitude=7.0000,
                recorded_at=base_time + timedelta(seconds=step_index * 30),
                accuracy_meters=8.0,
            )
        )

    # Act
    cleaned = sanitize_and_trim_trace(generated_points)

    # Assert
    assert len(cleaned.points) >= 2
    for point_index in range(1, len(cleaned.points)):
        assert (
            cleaned.points[point_index].recorded_at >= cleaned.points[point_index - 1].recorded_at
        )
        assert cleaned.points[point_index].accuracy_meters <= 50.0
