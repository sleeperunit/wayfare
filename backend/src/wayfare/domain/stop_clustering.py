"""DBSCAN spatial clustering of transit dwell coordinates into fuzzy boarding zones."""

from __future__ import annotations

from collections.abc import Sequence

import h3

from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import StopCluster, TracePoint

DEFAULT_EPSILON_METERS = 85.0
DEFAULT_MIN_SAMPLES = 2
MIN_STOP_RADIUS_METERS = 25.0


def cluster_dwell_stops(
    dwell_points: Sequence[TracePoint],
    *,
    epsilon_meters: float = DEFAULT_EPSILON_METERS,
    min_samples: int = DEFAULT_MIN_SAMPLES,
) -> list[StopCluster]:
    """Cluster transit dwell points into fuzzy boarding stop zones using Haversine DBSCAN.

    Args:
        dwell_points: Slow/stopped trace coordinates emitted by privacy trimming.
        epsilon_meters: Maximum neighborhood radius in meters.
        min_samples: Minimum dwell observations required to form a boarding cluster.

    Returns:
        Sorted list of StopCluster zones ordered by sample_count descending.
    """
    if len(dwell_points) < min_samples:
        return []
    labels = _run_dbscan(dwell_points, epsilon_meters, min_samples)
    grouped: dict[int, list[TracePoint]] = {}
    for point_index, cluster_label in enumerate(labels):
        if cluster_label >= 0:
            grouped.setdefault(cluster_label, []).append(dwell_points[point_index])
    clusters = [_build_cluster(members) for members in grouped.values()]
    return sorted(clusters, key=lambda cluster: cluster.sample_count, reverse=True)


def _run_dbscan(
    points: Sequence[TracePoint],
    epsilon_meters: float,
    min_samples: int,
) -> list[int]:
    unvisited = -2
    noise = -1
    labels = [unvisited] * len(points)
    next_cluster_id = 0
    for seed_index in range(len(points)):
        if labels[seed_index] != unvisited:
            continue
        neighbors = _region_query(points, seed_index, epsilon_meters)
        if len(neighbors) < min_samples:
            labels[seed_index] = noise
            continue
        _expand_cluster(
            points,
            labels,
            seed_index,
            neighbors,
            next_cluster_id,
            epsilon_meters,
            min_samples,
        )
        next_cluster_id += 1
    return labels


def _expand_cluster(
    points: Sequence[TracePoint],
    labels: list[int],
    seed_index: int,
    seed_neighbors: list[int],
    cluster_id: int,
    epsilon_meters: float,
    min_samples: int,
) -> None:
    labels[seed_index] = cluster_id
    queue = list(seed_neighbors)
    known = set(queue)
    cursor = 0
    while cursor < len(queue):
        member_index = queue[cursor]
        cursor += 1
        if labels[member_index] == -1:
            labels[member_index] = cluster_id
        if labels[member_index] != -2:
            continue
        labels[member_index] = cluster_id
        member_neighbors = _region_query(points, member_index, epsilon_meters)
        if len(member_neighbors) >= min_samples:
            _enqueue_new_neighbors(queue, known, member_neighbors)


def _enqueue_new_neighbors(
    queue: list[int],
    known: set[int],
    candidates: Sequence[int],
) -> None:
    for neighbor_index in candidates:
        if neighbor_index not in known:
            known.add(neighbor_index)
            queue.append(neighbor_index)


def _region_query(
    points: Sequence[TracePoint],
    center_index: int,
    epsilon_meters: float,
) -> list[int]:
    center_point = points[center_index]
    matches: list[int] = []
    for candidate_index, candidate_point in enumerate(points):
        distance = haversine_meters(
            center_point.latitude,
            center_point.longitude,
            candidate_point.latitude,
            candidate_point.longitude,
        )
        if distance <= epsilon_meters:
            matches.append(candidate_index)
    return matches


def _build_cluster(members: Sequence[TracePoint]) -> StopCluster:
    mean_lat = sum(member.latitude for member in members) / len(members)
    mean_lon = sum(member.longitude for member in members) / len(members)
    max_spread = max(
        haversine_meters(mean_lat, mean_lon, member.latitude, member.longitude)
        for member in members
    )
    radius_meters = round(max(MIN_STOP_RADIUS_METERS, max_spread), 1)
    cell_id = h3.latlng_to_cell(mean_lat, mean_lon, 8)
    return StopCluster(
        centroid_latitude=round(mean_lat, 6),
        centroid_longitude=round(mean_lon, 6),
        radius_meters=radius_meters,
        sample_count=len(members),
        h3_cell_res8=cell_id,
    )
