"""Find a transit itinerary while preserving its individual rides and walking transfers."""

from __future__ import annotations

import heapq
import re
from collections.abc import Iterator, Sequence

from wayfare.domain.models import (
    CorridorEdge,
    ItineraryOption,
    RouteLeg,
    StopZoneNode,
)
from wayfare.domain.routing_edges import (
    INTERMEDIATE_STOP_SNAP_METERS,
    GraphEdge,
    build_routing_adjacency,
)

DEFAULT_MAX_WALK_METERS = 450.0

__all__ = [
    "DEFAULT_MAX_WALK_METERS",
    "INTERMEDIATE_STOP_SNAP_METERS",
    "find_itineraries",
    "merge_stops_by_slug",
    "resolve_stop_candidates",
]


def merge_stops_by_slug(stops: Sequence[StopZoneNode]) -> dict[str, StopZoneNode]:
    """Deduplicate stop nodes by slug while unioning aliases across packs."""
    merged: dict[str, StopZoneNode] = {}
    for stop in stops:
        existing = merged.get(stop.slug)
        if existing is None:
            merged[stop.slug] = stop
            continue
        combined_aliases = tuple(dict.fromkeys([*existing.aliases, *stop.aliases]))
        merged[stop.slug] = StopZoneNode(
            slug=existing.slug,
            name=existing.name,
            aliases=combined_aliases,
            latitude=existing.latitude,
            longitude=existing.longitude,
            boarding_hint=existing.boarding_hint,
            pack_id=existing.pack_id,
        )
    return merged


def resolve_stop_candidates(
    stops: Sequence[StopZoneNode],
    query_text: str,
    limit: int = 3,
) -> list[StopZoneNode]:
    """Resolve at most one stop; a result limit must never hide ambiguity."""
    if limit < 1:
        return []
    match = _resolve_stop(merge_stops_by_slug(stops), query_text)
    return [match] if match else []


def find_itineraries(
    stops: Sequence[StopZoneNode],
    corridors: Sequence[CorridorEdge],
    origin_query: str,
    destination_query: str,
    *,
    max_walk_meters: float = DEFAULT_MAX_WALK_METERS,
    max_results: int = 3,
) -> list[ItineraryOption]:
    """Return one connected itinerary, or none for ambiguous or unreachable endpoints."""
    if max_results < 1:
        return []
    stop_by_slug = merge_stops_by_slug(stops)
    origin = _resolve_stop(stop_by_slug, origin_query)
    destination = _resolve_stop(stop_by_slug, destination_query)
    if not origin or not destination or origin.slug == destination.slug:
        return []
    adjacency = build_routing_adjacency(stop_by_slug, corridors, max_walk_meters)
    direct = _priority_ride(adjacency[origin.slug], destination.slug)
    edges = [direct] if direct else _find_path(origin.slug, destination.slug, adjacency)
    return [_build_itinerary(edges, stop_by_slug)] if edges else []


def _resolve_stop(by_slug: dict[str, StopZoneNode], query_text: str) -> StopZoneNode | None:
    normalized = _normalize_place_text(query_text)
    if not normalized:
        return None
    # Slugs are identifiers, not extra aliases made by removing their punctuation.
    identified = by_slug.get(query_text.strip().lower())
    if identified is not None:
        return identified
    matches = [stop for stop in by_slug.values() if _normalize_place_text(stop.name) == normalized]
    if not matches:
        matches = [
            stop
            for stop in by_slug.values()
            if any(_normalize_place_text(alias) == normalized for alias in stop.aliases)
        ]
    return matches[0] if len(matches) == 1 else None


def _normalize_place_text(raw_text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", raw_text.lower()).strip()


def _priority_ride(outgoing: Sequence[GraphEdge], destination_slug: str) -> GraphEdge | None:
    for edge in outgoing:
        if edge.leg_kind != "transit" or edge.destination_slug != destination_slug:
            continue
        if edge.is_community_traced or edge.fare_max > 0 or edge.callout_label.strip():
            return edge
    return None


def _find_path(
    origin_slug: str,
    destination_slug: str,
    adjacency: dict[str, list[GraphEdge]],
) -> list[GraphEdge]:
    # A sequence number keeps equal-cost paths in insertion order, as in the offline router.
    frontier: list[tuple[float, int, str, list[GraphEdge]]] = [(0.0, 0, origin_slug, [])]
    best_cost = {origin_slug: 0.0}
    sequence = 0
    while frontier:
        cost, _, slug, path = heapq.heappop(frontier)
        if slug == destination_slug:
            return path
        if cost > best_cost[slug]:
            continue
        for edge, next_cost in _improvements(adjacency[slug], cost, bool(path), best_cost):
            sequence += 1
            target = edge.destination_slug
            best_cost[target] = next_cost
            heapq.heappush(frontier, (next_cost, sequence, target, [*path, edge]))
    return []


def _improvements(
    outgoing: Sequence[GraphEdge],
    cost: float,
    has_previous_leg: bool,
    best_cost: dict[str, float],
) -> Iterator[tuple[GraphEdge, float]]:
    for edge in outgoing:
        distance_cost = (edge.distance_meters / 1000.0) * 0.45
        priority = 0.55 if edge.is_community_traced else 1.0
        transfer_cost = 5.0 if has_previous_leg and edge.leg_kind == "transit" else 0.0
        next_cost = cost + (edge.estimated_minutes + distance_cost) * priority + transfer_cost
        if next_cost < best_cost.get(edge.destination_slug, float("inf")):
            yield edge, next_cost


def _build_itinerary(
    edges: Sequence[GraphEdge],
    stop_by_slug: dict[str, StopZoneNode],
) -> ItineraryOption:
    legs = tuple(
        RouteLeg(
            leg_kind=edge.leg_kind,
            origin_name=stop_by_slug[edge.origin_slug].name,
            destination_name=stop_by_slug[edge.destination_slug].name,
            corridor_slug=edge.corridor_slug,
            callout_label=edge.callout_label,
            vehicle_modes=edge.vehicle_modes,
            fare_min=edge.fare_min,
            fare_max=edge.fare_max,
            estimated_minutes=edge.estimated_minutes,
            boarding_hint=edge.boarding_hint,
            is_inferred=edge.is_inferred,
        )
        for edge in edges
    )
    rides = [leg for leg in legs if leg.leg_kind == "transit"]
    label = "Estimated route" if legs[0].is_inferred else "Direct"
    return ItineraryOption(
        strategy_label="Connecting route" if len(legs) > 1 else label,
        total_fare_min=sum(leg.fare_min for leg in rides),
        total_fare_max=sum(leg.fare_max for leg in rides),
        total_minutes=sum(leg.estimated_minutes for leg in legs),
        transfer_count=max(0, len(rides) - 1),
        has_unpriced_legs=any(leg.fare_max <= 0 for leg in rides),
        legs=legs,
    )
