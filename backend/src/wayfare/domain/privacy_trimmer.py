"""Privacy-preserving GPS trace sanitization and endpoint trimming."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from wayfare.domain.exceptions import InvalidTraceError
from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import CleanedTrace, StopZoneNode, TracePoint


@dataclass(frozen=True, slots=True)
class PrivacyTrimConfig:
    """Thresholds controlling GPS outlier filtering and endpoint privacy buffers."""

    max_accuracy_meters: float = 50.0
    max_plausible_speed_mps: float = 36.0
    walking_speed_mps: float = 1.5
    dwell_speed_mps: float = 1.2
    dwell_min_seconds: float = 15.0
    endpoint_buffer_meters: float = 150.0
    public_landmark_grace_meters: float = 120.0


def sanitize_and_trim_trace(
    raw_points: Sequence[TracePoint],
    public_landmarks: Sequence[StopZoneNode] = (),
    trim_config: PrivacyTrimConfig | None = None,
) -> CleanedTrace:
    """Filter GPS spikes and strip private residential start/end tails.

    Args:
        raw_points: Chronologically ordered or unordered GPS trace points.
        public_landmarks: Canonical boarding zones exempt from endpoint trimming.
        trim_config: Optional threshold overrides.

    Returns:
        CleanedTrace containing sanitized riding points and detected dwell points.

    Raises:
        InvalidTraceError: If fewer than 2 valid points remain after trimming.
    """
    active_config = trim_config or PrivacyTrimConfig()
    sorted_points = sorted(raw_points, key=lambda point: point.recorded_at)
    accurate_points, dropped_accuracy = _filter_by_accuracy(sorted_points, active_config)
    despiked_points, dropped_spikes = _filter_teleport_spikes(accurate_points, active_config)
    trimmed_points, trimmed_start, trimmed_end = _trim_private_endpoints(
        despiked_points, public_landmarks, active_config
    )
    if len(trimmed_points) < 2:
        raise InvalidTraceError("Insufficient valid riding points remain after privacy trimming")
    dwell_points = _detect_dwell_points(trimmed_points, active_config)
    return CleanedTrace(
        points=tuple(trimmed_points),
        dwell_points=tuple(dwell_points),
        dropped_spike_count=dropped_accuracy + dropped_spikes,
        trimmed_start_count=trimmed_start,
        trimmed_end_count=trimmed_end,
    )


def _filter_by_accuracy(
    ordered_points: Sequence[TracePoint],
    trim_config: PrivacyTrimConfig,
) -> tuple[list[TracePoint], int]:
    kept_points: list[TracePoint] = []
    dropped_count = 0
    for point in ordered_points:
        if point.accuracy_meters <= trim_config.max_accuracy_meters:
            kept_points.append(point)
        else:
            dropped_count += 1
    return kept_points, dropped_count


def _filter_teleport_spikes(
    ordered_points: Sequence[TracePoint],
    trim_config: PrivacyTrimConfig,
) -> tuple[list[TracePoint], int]:
    if not ordered_points:
        return [], 0
    kept_points: list[TracePoint] = [ordered_points[0]]
    dropped_count = 0
    for point in ordered_points[1:]:
        implied_speed = _segment_speed_mps(kept_points[-1], point)
        if implied_speed <= trim_config.max_plausible_speed_mps:
            kept_points.append(point)
        else:
            dropped_count += 1
    return kept_points, dropped_count


def _trim_private_endpoints(
    despiked_points: Sequence[TracePoint],
    public_landmarks: Sequence[StopZoneNode],
    trim_config: PrivacyTrimConfig,
) -> tuple[list[TracePoint], int, int]:
    if len(despiked_points) < 2:
        return list(despiked_points), 0, 0
    start_index = _find_start_cut_index(despiked_points, public_landmarks, trim_config)
    end_index = _find_end_cut_index(despiked_points, public_landmarks, trim_config, start_index)
    trimmed_start = start_index
    trimmed_end = len(despiked_points) - 1 - end_index
    return list(despiked_points[start_index : end_index + 1]), trimmed_start, trimmed_end


def _find_start_cut_index(
    points: Sequence[TracePoint],
    public_landmarks: Sequence[StopZoneNode],
    trim_config: PrivacyTrimConfig,
) -> int:
    anchor_point = points[0]
    if _is_near_public_landmark(anchor_point, public_landmarks, trim_config):
        return 0
    cut_index = 0
    while cut_index + 1 < len(points):
        candidate = points[cut_index]
        if _is_near_public_landmark(candidate, public_landmarks, trim_config):
            break
        distance_from_start = haversine_meters(
            anchor_point.latitude,
            anchor_point.longitude,
            candidate.latitude,
            candidate.longitude,
        )
        step_speed = _segment_speed_mps(candidate, points[cut_index + 1])
        if (
            distance_from_start >= trim_config.endpoint_buffer_meters
            and step_speed >= trim_config.walking_speed_mps
        ):
            break
        cut_index += 1
    return cut_index


def _find_end_cut_index(
    points: Sequence[TracePoint],
    public_landmarks: Sequence[StopZoneNode],
    trim_config: PrivacyTrimConfig,
    min_index: int,
) -> int:
    anchor_point = points[-1]
    if _is_near_public_landmark(anchor_point, public_landmarks, trim_config):
        return len(points) - 1
    cut_index = len(points) - 1
    while cut_index - 1 > min_index:
        candidate = points[cut_index]
        if _is_near_public_landmark(candidate, public_landmarks, trim_config):
            break
        distance_from_end = haversine_meters(
            anchor_point.latitude,
            anchor_point.longitude,
            candidate.latitude,
            candidate.longitude,
        )
        step_speed = _segment_speed_mps(points[cut_index - 1], candidate)
        if (
            distance_from_end >= trim_config.endpoint_buffer_meters
            and step_speed >= trim_config.walking_speed_mps
        ):
            break
        cut_index -= 1
    return cut_index


def _is_near_public_landmark(
    point: TracePoint,
    public_landmarks: Sequence[StopZoneNode],
    trim_config: PrivacyTrimConfig,
) -> bool:
    for landmark in public_landmarks:
        distance = haversine_meters(
            point.latitude,
            point.longitude,
            landmark.latitude,
            landmark.longitude,
        )
        if distance <= trim_config.public_landmark_grace_meters:
            return True
    return False


def _detect_dwell_points(
    points: Sequence[TracePoint],
    trim_config: PrivacyTrimConfig,
) -> list[TracePoint]:
    dwells: list[TracePoint] = []
    for idx in range(len(points) - 1):
        elapsed = (points[idx + 1].recorded_at - points[idx].recorded_at).total_seconds()
        step_speed = _segment_speed_mps(points[idx], points[idx + 1])
        if elapsed >= trim_config.dwell_min_seconds and step_speed <= trim_config.dwell_speed_mps:
            dwells.append(points[idx])
    return dwells


def _segment_speed_mps(origin_point: TracePoint, target_point: TracePoint) -> float:
    elapsed_seconds = (target_point.recorded_at - origin_point.recorded_at).total_seconds()
    if elapsed_seconds <= 0.0:
        return 0.0
    distance = haversine_meters(
        origin_point.latitude,
        origin_point.longitude,
        target_point.latitude,
        target_point.longitude,
    )
    return distance / elapsed_seconds
