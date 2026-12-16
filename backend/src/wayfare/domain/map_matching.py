"""Noisy GPS map-matching onto candidate road and transit corridor geometries."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Protocol

import h3
from shapely.geometry import LineString, Point
from shapely.ops import substring

from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import CoordinatePair, SnappedTrace, TracePoint

DEFAULT_SIGMA_METERS = 35.0
MAX_SNAP_OFFSET_METERS = 120.0
MIN_SNAPPED_RATIO = 0.50


@dataclass(frozen=True, slots=True)
class CorridorGeometry:
    """Candidate canonical transit corridor polyline in (longitude, latitude) order."""

    corridor_slug: str
    coordinates: tuple[CoordinatePair, ...]


class MapMatcherProtocol(Protocol):
    """Protocol enabling pluggable local or external (Valhalla Meili) map-matching."""

    def match_trace(
        self,
        trace_points: Sequence[TracePoint],
        candidates: Sequence[CorridorGeometry],
    ) -> SnappedTrace:
        """Snap GPS points onto candidate road or corridor geometries."""


class LocalCorridorMatcher:
    """Deterministic Viterbi-inspired emission + progression matcher over corridor lines."""

    def __init__(
        self,
        sigma_meters: float = DEFAULT_SIGMA_METERS,
        max_snap_distance_meters: float = MAX_SNAP_OFFSET_METERS,
    ) -> None:
        self._sigma_meters = sigma_meters
        self._max_snap_distance_meters = max_snap_distance_meters

    def match_trace(
        self,
        trace_points: Sequence[TracePoint],
        candidates: Sequence[CorridorGeometry],
    ) -> SnappedTrace:
        """Snap noisy trace coordinates onto the best-matching corridor geometry.

        Args:
            trace_points: Sanitized chronological GPS points.
            candidates: Candidate corridor polylines within the city bounding box.

        Returns:
            SnappedTrace containing matched corridor slug, coordinates, and H3 cells.
        """
        raw_coords = tuple((point.longitude, point.latitude) for point in trace_points)
        if len(trace_points) < 2 or not candidates:
            return _unmatched_result(raw_coords)
        best_match = _select_best_candidate(
            trace_points,
            candidates,
            self._sigma_meters,
            self._max_snap_distance_meters,
        )
        return best_match if best_match is not None else _unmatched_result(raw_coords)


def _select_best_candidate(
    trace_points: Sequence[TracePoint],
    candidates: Sequence[CorridorGeometry],
    sigma_meters: float,
    max_distance_meters: float,
) -> SnappedTrace | None:
    best_score = 0.0
    best_snapped: SnappedTrace | None = None
    for candidate in candidates:
        if len(candidate.coordinates) < 2:
            continue
        scored = _score_candidate(trace_points, candidate, sigma_meters, max_distance_meters)
        if scored is None:
            continue
        candidate_score, snapped_trace = scored
        if candidate_score > best_score:
            best_score = candidate_score
            best_snapped = snapped_trace
    return best_snapped


def _score_candidate(
    trace_points: Sequence[TracePoint],
    candidate: CorridorGeometry,
    sigma_meters: float,
    max_distance_meters: float,
) -> tuple[float, SnappedTrace] | None:
    line = LineString(candidate.coordinates)
    snapped_coords, fractions, offsets = _project_points(trace_points, line)
    in_corridor_count = sum(1 for offset in offsets if offset <= max_distance_meters)
    snapped_ratio = in_corridor_count / len(offsets)
    mean_offset = sum(offsets) / len(offsets)
    if snapped_ratio < MIN_SNAPPED_RATIO or mean_offset > max_distance_meters:
        return None
    progression_score = _monotonic_progression_ratio(fractions)
    mean_emission = sum(math.exp(-0.5 * (offset / sigma_meters) ** 2) for offset in offsets) / len(
        offsets
    )
    total_score = mean_emission * (0.4 + 0.6 * progression_score) * snapped_ratio
    road_subcoords = _extract_road_subpath(line, fractions, snapped_coords)
    snapped_trace = SnappedTrace(
        matched_corridor_slug=candidate.corridor_slug,
        snapped_coordinates=tuple(road_subcoords),
        snapped_ratio=round(snapped_ratio, 4),
        mean_offset_meters=round(mean_offset, 2),
        h3_cells_res8=_extract_unique_h3_cells(road_subcoords),
    )
    return total_score, snapped_trace


def _extract_road_subpath(
    corridor_line: LineString,
    fractions: Sequence[float],
    fallback_coords: Sequence[CoordinatePair],
) -> list[CoordinatePair]:
    if len(fractions) < 2:
        return list(fallback_coords)
    line_len = corridor_line.length or 1e-9
    start_dist = max(0.0, min(fractions[0], fractions[-1]) * line_len)
    end_dist = min(line_len, max(fractions[0], fractions[-1]) * line_len)
    if end_dist - start_dist <= 1e-7:
        return list(fallback_coords)
    sliced = substring(corridor_line, start_dist, end_dist)
    if not isinstance(sliced, LineString) or len(sliced.coords) < 2:
        return list(fallback_coords)
    pairs = [(round(float(lon), 6), round(float(lat), 6)) for lon, lat in sliced.coords]
    return list(reversed(pairs)) if fractions[-1] < fractions[0] else pairs


def _project_points(
    trace_points: Sequence[TracePoint],
    corridor_line: LineString,
) -> tuple[list[CoordinatePair], list[float], list[float]]:
    snapped_coords: list[CoordinatePair] = []
    fractions: list[float] = []
    offsets: list[float] = []
    line_length = corridor_line.length or 1e-9
    for point in trace_points:
        shapely_point = Point(point.longitude, point.latitude)
        projected_dist = corridor_line.project(shapely_point)
        projected_point = corridor_line.interpolate(projected_dist)
        snapped_lon, snapped_lat = projected_point.coords[0]
        snapped_coords.append((round(snapped_lon, 6), round(snapped_lat, 6)))
        fractions.append(projected_dist / line_length)
        offsets.append(haversine_meters(point.latitude, point.longitude, snapped_lat, snapped_lon))
    return snapped_coords, fractions, offsets


def _monotonic_progression_ratio(fractions: Sequence[float]) -> float:
    if len(fractions) < 2:
        return 1.0
    forward_steps = sum(
        1 for idx in range(1, len(fractions)) if fractions[idx] >= fractions[idx - 1] - 0.03
    )
    return forward_steps / (len(fractions) - 1)


def _unmatched_result(raw_coords: tuple[CoordinatePair, ...]) -> SnappedTrace:
    return SnappedTrace(
        matched_corridor_slug=None,
        snapped_coordinates=raw_coords,
        snapped_ratio=0.0,
        mean_offset_meters=0.0,
        h3_cells_res8=_extract_unique_h3_cells(raw_coords),
    )


def _extract_unique_h3_cells(coordinates: Sequence[CoordinatePair]) -> tuple[str, ...]:
    seen_cells: dict[str, None] = {}
    for lon_value, lat_value in coordinates:
        cell_id = h3.latlng_to_cell(lat_value, lon_value, 8)
        seen_cells[cell_id] = None
    return tuple(seen_cells.keys())
