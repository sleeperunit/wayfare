"""Directional corridor deduplication and verification threshold evaluation."""

from __future__ import annotations

from collections.abc import Sequence

from wayfare.domain.geometry_utils import angular_difference_degrees, compute_bearing_degrees
from wayfare.domain.models import (
    CoordinatePair,
    CorridorMatchCandidate,
    DedupDecision,
    SnappedTrace,
)

DEFAULT_JACCARD_THRESHOLD = 0.72
MAX_HEADING_DELTA_DEGREES = 65.0
VERIFIED_DEVICE_THRESHOLD = 3


def match_or_merge_corridor(
    snapped_trace: SnappedTrace,
    existing_corridors: Sequence[CorridorMatchCandidate],
    *,
    is_device_already_counted: bool = False,
    jaccard_threshold: float = DEFAULT_JACCARD_THRESHOLD,
) -> DedupDecision:
    """Match a snapped trace to a directional corridor or mark it distinct."""
    trace_cells = frozenset(snapped_trace.h3_cells_res8)
    if len(snapped_trace.snapped_coordinates) < 2 or not trace_cells:
        return DedupDecision(None, 0.0, False, 0)
    trace_bearing = _trace_bearing(
        snapped_trace.snapped_coordinates[0], snapped_trace.snapped_coordinates[-1]
    )
    best_candidate, best_jaccard = _find_best_overlapping_corridor(
        trace_cells, trace_bearing, existing_corridors, jaccard_threshold
    )
    if best_candidate is None:
        return DedupDecision(None, round(best_jaccard, 4), False, 0)
    increment = 0 if is_device_already_counted else 1
    updated_count = best_candidate.distinct_device_count + increment
    return DedupDecision(
        matched_corridor_slug=best_candidate.corridor_slug,
        jaccard_similarity=round(best_jaccard, 4),
        should_promote_verified=updated_count >= VERIFIED_DEVICE_THRESHOLD,
        updated_distinct_device_count=updated_count,
    )


def _find_best_overlapping_corridor(
    trace_cells: frozenset[str],
    trace_bearing: float,
    existing_corridors: Sequence[CorridorMatchCandidate],
    jaccard_threshold: float,
) -> tuple[CorridorMatchCandidate | None, float]:
    best_candidate: CorridorMatchCandidate | None = None
    best_score = 0.0
    for candidate in existing_corridors:
        if not _directions_align(trace_bearing, candidate):
            continue
        jaccard_score = _jaccard_similarity(trace_cells, candidate.h3_cells_res8)
        if jaccard_score >= jaccard_threshold and jaccard_score > best_score:
            best_score = jaccard_score
            best_candidate = candidate
    return best_candidate, best_score


def _directions_align(trace_bearing: float, candidate: CorridorMatchCandidate) -> bool:
    candidate_bearing = _trace_bearing(candidate.start_coordinate, candidate.end_coordinate)
    return angular_difference_degrees(trace_bearing, candidate_bearing) <= MAX_HEADING_DELTA_DEGREES


def _trace_bearing(start_coord: CoordinatePair, end_coord: CoordinatePair) -> float:
    start_lon, start_lat = start_coord
    end_lon, end_lat = end_coord
    return compute_bearing_degrees(start_lat, start_lon, end_lat, end_lon)


def _jaccard_similarity(first_cells: frozenset[str], second_cells: frozenset[str]) -> float:
    union_count = len(first_cells | second_cells)
    if union_count == 0:
        return 0.0
    return len(first_cells & second_cells) / union_count
