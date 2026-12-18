"""Immutable domain value objects and enumerations across geospatial and fare logic."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum

CoordinatePair = tuple[float, float]


class VehicleMode(StrEnum):
    """Informal and semi-formal transit vehicle categories."""

    BUS = "bus"
    MINIBUS = "minibus"
    KEKE = "keke"
    SHARED_CAB = "shared_cab"
    OKADA = "okada"
    INTERCITY_SIENNA = "intercity_sienna"


class TimeBucket(StrEnum):
    """Coarse time-of-day buckets matching typical surge pricing cycles."""

    EARLY_MORNING = "early_morning"
    MORNING_PEAK = "morning_peak"
    MIDDAY = "midday"
    EVENING_PEAK = "evening_peak"
    LATE_NIGHT = "late_night"


class TripCondition(StrEnum):
    """Observable road and weather conditions affecting transport fares."""

    NORMAL = "normal"
    RAIN = "rain"
    TRAFFIC_GRIDLOCK = "traffic_gridlock"
    FUEL_SURGE = "fuel_surge"
    LATE_NIGHT = "late_night"


class SurveyKind(StrEnum):
    """Categorizes whether a survey came from a live user question or periodic freshness."""

    LIVE_QUESTION = "live_question"
    RANDOM_ANALYTICAL = "random_analytical"


class QuestionStatus(StrEnum):
    """Lifecycle states for live Ask Tfare questions."""

    OPEN = "open"
    ANALYZED = "analyzed"
    EXPIRED = "expired"


@dataclass(frozen=True, slots=True)
class TracePoint:
    """Single GPS track observation before privacy trimming and map-matching."""

    latitude: float
    longitude: float
    recorded_at: datetime
    accuracy_meters: float = 10.0
    speed_mps: float | None = None


@dataclass(frozen=True, slots=True)
class CleanedTrace:
    """Privacy-trimmed GPS track cleared of noisy spikes and residential walking tails."""

    points: tuple[TracePoint, ...]
    dwell_points: tuple[TracePoint, ...]
    dropped_spike_count: int
    trimmed_start_count: int
    trimmed_end_count: int


@dataclass(frozen=True, slots=True)
class SnappedTrace:
    """Result of snapping a cleaned trace onto a candidate road or transit corridor."""

    matched_corridor_slug: str | None
    snapped_coordinates: tuple[CoordinatePair, ...]
    snapped_ratio: float
    mean_offset_meters: float
    h3_cells_res8: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class StopCluster:
    """Fuzzy boarding landmark zone derived from DBSCAN dwell clustering."""

    centroid_latitude: float
    centroid_longitude: float
    radius_meters: float
    sample_count: int
    h3_cell_res8: str


@dataclass(frozen=True, slots=True)
class CorridorMatchCandidate:
    """Existing canonical corridor metadata evaluated during trace deduplication."""

    corridor_slug: str
    h3_cells_res8: frozenset[str]
    start_coordinate: CoordinatePair
    end_coordinate: CoordinatePair
    distinct_device_count: int


@dataclass(frozen=True, slots=True)
class DedupDecision:
    """Outcome of matching a newly snapped trace against existing corridors."""

    matched_corridor_slug: str | None
    jaccard_similarity: float
    should_promote_verified: bool
    updated_distinct_device_count: int


@dataclass(frozen=True, slots=True)
class FareObservation:
    """Single crowdsourced fare report used in outlier-resistant aggregation."""

    fare_amount: int
    vehicle_mode: VehicleMode
    condition: TripCondition
    observed_at: datetime
    device_trust_score: float = 1.0
    landmark_tip: str | None = None


@dataclass(frozen=True, slots=True)
class FareSummary:
    """Aggregated transport fare analytics for a corridor or Q&A response set."""

    currency_code: str
    sample_count: int
    rejected_outlier_count: int
    min_fare: int
    p25_fare: int
    median_fare: int
    p75_fare: int
    max_fare: int
    confidence_score: float
    dominant_conditions: tuple[TripCondition, ...]
    mode_medians: dict[str, int]
    landmark_tips: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class SurveyDeviceProfile:
    """Eligibility profile for anonymous geo-targeted survey selection."""

    device_id: str
    recent_h3_cells: frozenset[str]
    commute_zone_slugs: frozenset[str]
    timezone: str
    quiet_hours_start: str
    quiet_hours_end: str
    daily_qa_count: int
    weekly_random_count: int
    weekly_survey_cap: int
    is_surveys_paused: bool
    has_push_subscription: bool
    last_surveyed_at: datetime | None


@dataclass(frozen=True, slots=True)
class StopZoneNode:
    """Canonical boarding hub node in the multi-criteria routing graph."""

    slug: str
    name: str
    aliases: tuple[str, ...]
    latitude: float
    longitude: float
    boarding_hint: str
    pack_id: str


@dataclass(frozen=True, slots=True)
class CorridorEdge:
    """Directed transit corridor edge connecting two canonical stop zones."""

    slug: str
    origin_slug: str
    destination_slug: str
    callout_label: str
    vehicle_modes: tuple[VehicleMode, ...]
    fare_min: int
    fare_max: int
    estimated_minutes: int
    headway_minutes: int
    coordinates: tuple[CoordinatePair, ...] = ()
    verification_status: str = "seeded"
    intermediate_stop_slugs: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class RouteLeg:
    """Single ride or walking-transfer leg inside a computed itinerary."""

    leg_kind: str
    origin_name: str
    destination_name: str
    corridor_slug: str | None
    callout_label: str
    vehicle_modes: tuple[str, ...]
    fare_min: int
    fare_max: int
    estimated_minutes: int
    boarding_hint: str
    is_inferred: bool


@dataclass(frozen=True, slots=True)
class ItineraryOption:
    """Ranked multi-leg transit option between origin and destination."""

    strategy_label: str
    total_fare_min: int
    total_fare_max: int
    total_minutes: int
    transfer_count: int
    has_unpriced_legs: bool
    legs: tuple[RouteLeg, ...]
