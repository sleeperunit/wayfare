"""Property and edge-case tests for MAD outlier filtering and weighted fare analytics."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from hypothesis import given, settings
from hypothesis import strategies as st

from wayfare.domain.fare_analyzer import analyze_fare_observations
from wayfare.domain.models import FareObservation, TripCondition, VehicleMode


def test_should_return_empty_summary_when_no_observations_provided() -> None:
    # Arrange / Act
    summary = analyze_fare_observations([], currency_code="NGN")

    # Assert
    assert summary.sample_count == 0
    assert summary.median_fare == 0
    assert summary.confidence_score == 0.0


def test_should_reject_troll_outlier_when_cluster_has_zero_mad() -> None:
    # Arrange
    now_time = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
    observations = [
        FareObservation(300, VehicleMode.BUS, TripCondition.NORMAL, now_time),
        FareObservation(300, VehicleMode.BUS, TripCondition.NORMAL, now_time),
        FareObservation(300, VehicleMode.MINIBUS, TripCondition.RAIN, now_time),
        FareObservation(95_000, VehicleMode.BUS, TripCondition.NORMAL, now_time),
    ]

    # Act
    summary = analyze_fare_observations(observations, reference_time=now_time)

    # Assert
    assert summary.rejected_outlier_count == 1
    assert summary.sample_count == 3
    assert summary.median_fare == 300
    assert summary.max_fare == 300
    assert summary.dominant_conditions == (TripCondition.RAIN,)
    assert summary.mode_medians == {"bus": 300, "minibus": 300}


def test_should_prioritize_recent_fares_with_short_half_life() -> None:
    # Arrange
    now_time = datetime(2026, 12, 14, 14, 0, tzinfo=UTC)
    observations = [
        FareObservation(
            200,
            VehicleMode.BUS,
            TripCondition.NORMAL,
            now_time - timedelta(hours=10),
        ),
        FareObservation(
            350,
            VehicleMode.MINIBUS,
            TripCondition.TRAFFIC_GRIDLOCK,
            now_time - timedelta(minutes=5),
        ),
        FareObservation(
            400,
            VehicleMode.MINIBUS,
            TripCondition.TRAFFIC_GRIDLOCK,
            now_time - timedelta(minutes=2),
            landmark_tip="Board under Rumuokoro flyover",
        ),
    ]

    # Act
    summary = analyze_fare_observations(observations, reference_time=now_time, half_life_hours=2.0)

    # Assert
    assert summary.median_fare >= 350
    assert summary.landmark_tips == ("Board under Rumuokoro flyover",)


@given(
    inlier_fares=st.lists(st.integers(min_value=250, max_value=350), min_size=5, max_size=12),
    troll_fare=st.integers(min_value=5_000, max_value=100_000),
)
@settings(max_examples=30)
def test_should_always_reject_extreme_fare_spike_via_mad(
    inlier_fares: list[int],
    troll_fare: int,
) -> None:
    # Arrange
    now_time = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
    observations = [
        FareObservation(fare_value, VehicleMode.BUS, TripCondition.NORMAL, now_time)
        for fare_value in [*inlier_fares, troll_fare]
    ]

    # Act
    summary = analyze_fare_observations(observations, reference_time=now_time)

    # Assert
    assert summary.rejected_outlier_count >= 1
    assert 250 <= summary.median_fare <= 350
    assert summary.max_fare <= 350
