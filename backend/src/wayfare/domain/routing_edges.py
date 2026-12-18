"""Adjacency graph construction and arc-length sub-segment scaling for transit corridors."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import CoordinatePair, CorridorEdge, StopZoneNode

INTERMEDIATE_STOP_SNAP_METERS = 25.0
WALKING_SPEED_MPS = 1.25


@dataclass(frozen=True, slots=True)
class GraphEdge:
    """Internal weighted edge representing either a transit ride or walking transfer."""

    leg_kind: str
    origin_slug: str
    destination_slug: str
    corridor_slug: str | None
    callout_label: str
    vehicle_modes: tuple[str, ...]
    fare_min: int
    fare_max: int
    estimated_minutes: int
    distance_meters: float
    boarding_hint: str
    is_inferred: bool
    is_community_traced: bool = False


def build_routing_adjacency(
    stop_by_slug: dict[str, StopZoneNode],
    corridors: Sequence[CorridorEdge],
    max_walk_meters: float,
) -> dict[str, list[GraphEdge]]:
    """Build directed transit + bidirectional sub-segment + walking transfer edges."""
    adjacency: dict[str, list[GraphEdge]] = {slug: [] for slug in stop_by_slug}
    directed_pairs: set[tuple[str, str]] = set()
    for corridor in corridors:
        if corridor.origin_slug in stop_by_slug and corridor.destination_slug in stop_by_slug:
            _add_corridor_and_subsegments(adjacency, directed_pairs, stop_by_slug, corridor)
    _ensure_bidirectional_transit(adjacency, directed_pairs, stop_by_slug)
    _append_walk_edges(adjacency, list(stop_by_slug.values()), max_walk_meters)
    return adjacency


def _add_corridor_and_subsegments(
    adjacency: dict[str, list[GraphEdge]],
    directed_pairs: set[tuple[str, str]],
    stop_by_slug: dict[str, StopZoneNode],
    corridor: CorridorEdge,
) -> None:
    chain = _ordered_stops_along_corridor(corridor, stop_by_slug)
    cum_meters = _cumulative_polyline_meters(corridor.coordinates)
    total_steps = max(1, len(chain) - 1)
    modes = tuple(mode.value for mode in corridor.vehicle_modes)
    for start_idx in range(len(chain) - 1):
        _emit_subsegments_from(
            start_idx,
            chain,
            cum_meters,
            total_steps,
            corridor,
            stop_by_slug,
            modes,
            adjacency,
            directed_pairs,
        )


def _emit_subsegments_from(
    start_idx: int,
    chain: list[tuple[int, str]],
    cum_meters: Sequence[float],
    total_steps: int,
    corridor: CorridorEdge,
    stop_by_slug: dict[str, StopZoneNode],
    modes: tuple[str, ...],
    adjacency: dict[str, list[GraphEdge]],
    directed_pairs: set[tuple[str, str]],
) -> None:
    orig_vertex, orig_slug = chain[start_idx]
    for end_idx in range(start_idx + 1, len(chain)):
        dest_vertex, dest_slug = chain[end_idx]
        is_full = start_idx == 0 and end_idx == total_steps
        if not is_full and (orig_slug, dest_slug) in directed_pairs:
            continue
        fraction = _segment_fraction(
            cum_meters, orig_vertex, dest_vertex, start_idx, end_idx, total_steps
        )
        seg_meters = _segment_distance_meters(
            cum_meters, orig_vertex, dest_vertex, stop_by_slug[orig_slug], stop_by_slug[dest_slug]
        )
        edge = _build_scaled_edge(
            corridor, stop_by_slug, modes, orig_slug, dest_slug, fraction, seg_meters, is_full
        )
        _upsert_shortest_directed_edge(adjacency[orig_slug], edge, is_full)
        directed_pairs.add((orig_slug, dest_slug))


def _segment_distance_meters(
    cum_meters: Sequence[float],
    orig_vertex: int,
    dest_vertex: int,
    orig_stop: StopZoneNode,
    dest_stop: StopZoneNode,
) -> float:
    if cum_meters and 0 <= orig_vertex < dest_vertex < len(cum_meters):
        span = cum_meters[dest_vertex] - cum_meters[orig_vertex]
        if span > 10.0:
            return span
    return haversine_meters(
        orig_stop.latitude, orig_stop.longitude, dest_stop.latitude, dest_stop.longitude
    )


def _upsert_shortest_directed_edge(
    bucket: list[GraphEdge],
    candidate: GraphEdge,
    is_full: bool,
) -> None:
    for idx, existing in enumerate(bucket):
        if (
            existing.leg_kind == "transit"
            and existing.destination_slug == candidate.destination_slug
        ):
            if existing.is_community_traced and not candidate.is_community_traced:
                return
            is_intercity_sub = not is_full and "intercity_sienna" in candidate.vehicle_modes
            should_replace = candidate.is_community_traced or (
                not is_intercity_sub
                and (is_full or candidate.distance_meters < existing.distance_meters * 0.92)
            )
            if should_replace:
                bucket[idx] = candidate
            return
    bucket.append(candidate)


def _cumulative_polyline_meters(coords: Sequence[CoordinatePair]) -> list[float]:
    totals = [0.0]
    for idx in range(1, len(coords)):
        prev_lon, prev_lat = coords[idx - 1]
        curr_lon, curr_lat = coords[idx]
        totals.append(totals[-1] + haversine_meters(prev_lat, prev_lon, curr_lat, curr_lon))
    return totals


def _segment_fraction(
    cum_meters: Sequence[float],
    orig_vertex: int,
    dest_vertex: int,
    start_idx: int,
    end_idx: int,
    total_steps: int,
) -> float:
    total_len = cum_meters[-1] if cum_meters else 0.0
    if total_len > 10.0 and 0 <= orig_vertex < dest_vertex < len(cum_meters):
        return max(0.08, min(1.0, (cum_meters[dest_vertex] - cum_meters[orig_vertex]) / total_len))
    return (end_idx - start_idx) / total_steps


def _build_scaled_edge(
    corridor: CorridorEdge,
    stop_by_slug: dict[str, StopZoneNode],
    modes: tuple[str, ...],
    orig_slug: str,
    dest_slug: str,
    fraction: float,
    distance_meters: float,
    is_full: bool,
) -> GraphEdge:
    fare_min = corridor.fare_min if is_full else _round_fare(corridor.fare_min * fraction)
    fare_max = (
        corridor.fare_max if is_full else max(fare_min, _round_fare(corridor.fare_max * fraction))
    )
    minutes = (
        corridor.estimated_minutes
        if is_full
        else max(4, round(corridor.estimated_minutes * fraction))
    )
    return GraphEdge(
        leg_kind="transit",
        origin_slug=orig_slug,
        destination_slug=dest_slug,
        corridor_slug=corridor.slug,
        callout_label=corridor.callout_label,
        vehicle_modes=modes,
        fare_min=fare_min,
        fare_max=fare_max,
        estimated_minutes=minutes,
        distance_meters=distance_meters,
        boarding_hint=stop_by_slug[orig_slug].boarding_hint,
        is_inferred=not is_full or not modes,
        is_community_traced=is_full and corridor.verification_status == "community_traced",
    )


def _round_fare(raw_fare: float) -> int:
    if raw_fare <= 0.0:
        return 0
    return max(50, int(round(raw_fare / 50.0) * 50))


def _ordered_stops_along_corridor(
    corridor: CorridorEdge,
    stop_by_slug: dict[str, StopZoneNode],
) -> list[tuple[int, str]]:
    last_idx = max(1, len(corridor.coordinates) - 1)
    endpoints = [(0, corridor.origin_slug), (last_idx, corridor.destination_slug)]
    if not corridor.intermediate_stop_slugs or corridor.verification_status == "community_traced":
        return endpoints
    chain = [endpoints[0]]
    seen = {corridor.origin_slug, corridor.destination_slug}
    for slug in corridor.intermediate_stop_slugs:
        stop = stop_by_slug.get(slug)
        if stop is None or slug in seen:
            return endpoints
        vertex = _next_stop_vertex(corridor.coordinates, stop, chain[-1][0] + 1)
        if vertex is None:
            # A partial or reordered chain would advertise service the seed did not declare.
            return endpoints
        chain.append((vertex, slug))
        seen.add(slug)
    return [*chain, endpoints[-1]]


def _next_stop_vertex(
    coordinates: Sequence[CoordinatePair], stop: StopZoneNode, start_index: int
) -> int | None:
    for index in range(start_index, len(coordinates) - 1):
        longitude, latitude = coordinates[index]
        offset = haversine_meters(stop.latitude, stop.longitude, latitude, longitude)
        if offset <= INTERMEDIATE_STOP_SNAP_METERS:
            return index
    return None


def _ensure_bidirectional_transit(
    adjacency: dict[str, list[GraphEdge]],
    directed_pairs: set[tuple[str, str]],
    stop_by_slug: dict[str, StopZoneNode],
) -> None:
    all_edges = [edge for edges in adjacency.values() for edge in edges]
    for edge in all_edges:
        rev_key = (edge.destination_slug, edge.origin_slug)
        if edge.leg_kind == "transit" and rev_key not in directed_pairs:
            directed_pairs.add(rev_key)
            adjacency[edge.destination_slug].append(_reverse_transit_edge(edge, stop_by_slug))


def _reverse_transit_edge(
    edge: GraphEdge,
    stop_by_slug: dict[str, StopZoneNode],
) -> GraphEdge:
    return GraphEdge(
        leg_kind="transit",
        origin_slug=edge.destination_slug,
        destination_slug=edge.origin_slug,
        # A reverse estimate can reuse costs, but not the opposite carriageway's geometry.
        corridor_slug=None,
        callout_label="",
        vehicle_modes=edge.vehicle_modes,
        fare_min=edge.fare_min,
        fare_max=edge.fare_max,
        estimated_minutes=edge.estimated_minutes,
        distance_meters=edge.distance_meters,
        boarding_hint=stop_by_slug[edge.destination_slug].boarding_hint,
        is_inferred=True,
    )


def _append_walk_edges(
    adjacency: dict[str, list[GraphEdge]],
    unique_stops: Sequence[StopZoneNode],
    max_walk_meters: float,
) -> None:
    for first_index, origin_stop in enumerate(unique_stops):
        for target_stop in unique_stops[first_index + 1 :]:
            _maybe_add_walk_pair(adjacency, origin_stop, target_stop, max_walk_meters)


def _maybe_add_walk_pair(
    adjacency: dict[str, list[GraphEdge]],
    origin_stop: StopZoneNode,
    target_stop: StopZoneNode,
    max_walk_meters: float,
) -> None:
    distance = haversine_meters(
        origin_stop.latitude,
        origin_stop.longitude,
        target_stop.latitude,
        target_stop.longitude,
    )
    if 1.0 <= distance <= max_walk_meters:
        walk_minutes = max(1, round(distance / (WALKING_SPEED_MPS * 60.0)))
        adjacency[origin_stop.slug].append(
            _walk_edge(origin_stop.slug, target_stop.slug, walk_minutes, distance)
        )
        adjacency[target_stop.slug].append(
            _walk_edge(target_stop.slug, origin_stop.slug, walk_minutes, distance)
        )


def _walk_edge(
    origin_slug: str,
    destination_slug: str,
    walk_minutes: int,
    distance_meters: float,
) -> GraphEdge:
    return GraphEdge(
        leg_kind="walk_transfer",
        origin_slug=origin_slug,
        destination_slug=destination_slug,
        corridor_slug=None,
        callout_label="",
        vehicle_modes=("walk",),
        fare_min=0,
        fare_max=0,
        estimated_minutes=walk_minutes,
        distance_meters=distance_meters,
        boarding_hint=(
            f"About {round(distance_meters)} m in a straight line. Check pedestrian access."
        ),
        is_inferred=True,
    )
