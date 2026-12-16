"""Multi-criteria transit routing graph across road-aligned corridors and walking transfers."""

from __future__ import annotations

import heapq
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass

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


@dataclass(frozen=True, slots=True)
class _StrategyProfile:
    """Weighting strategy producing distinct pareto route recommendations."""

    label: str
    cost_fn: Callable[[GraphEdge, bool], float]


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
    """Match a commuter place query against landmark slugs, names, and aliases."""
    normalized = _normalize_place_text(query_text)
    if not normalized:
        return []
    unique_stops = list(merge_stops_by_slug(stops).values())
    scored = [(_score_stop_match(stop, normalized), stop) for stop in unique_stops]
    valid = [pair for pair in scored if pair[0] > 0]
    if not valid:
        return []
    valid.sort(key=lambda pair: (-pair[0], pair[1].name))
    top_score = valid[0][0]
    min_allowed_score = 90 if top_score >= 90 else max(1, top_score - 15)
    filtered = [pair[1] for pair in valid if pair[0] >= min_allowed_score]
    return filtered[:limit]


def find_itineraries(
    stops: Sequence[StopZoneNode],
    corridors: Sequence[CorridorEdge],
    origin_query: str,
    destination_query: str,
    *,
    max_walk_meters: float = DEFAULT_MAX_WALK_METERS,
    max_results: int = 3,
) -> list[ItineraryOption]:
    """Compute the single 1-leg Direct A-to-B transit itinerary."""
    stop_by_slug = merge_stops_by_slug(stops)
    unique_stops = list(stop_by_slug.values())
    origin_matches = resolve_stop_candidates(unique_stops, origin_query)
    destination_matches = resolve_stop_candidates(unique_stops, destination_query)
    if not origin_matches or not destination_matches:
        return []
    adjacency = build_routing_adjacency(stop_by_slug, corridors, max_walk_meters)
    return _collect_distinct_itineraries(
        origin_matches=origin_matches,
        destination_slugs={stop.slug for stop in destination_matches},
        stop_by_slug=stop_by_slug,
        adjacency=adjacency,
        strategies=_build_strategies(),
        max_results=max_results,
    )


def _normalize_place_text(raw_text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", raw_text.lower()).strip()


def _score_stop_match(stop: StopZoneNode, normalized_query: str) -> int:
    candidates = [
        _normalize_place_text(stop.slug),
        _normalize_place_text(stop.name),
        *(_normalize_place_text(alias) for alias in stop.aliases),
    ]
    return max((_score_single_candidate(cand, normalized_query) for cand in candidates), default=0)


def _score_single_candidate(candidate: str, normalized_query: str) -> int:
    if not candidate:
        return 0
    if candidate == normalized_query:
        return 100
    if candidate.startswith(f"{normalized_query} "):
        return 84
    candidate_tokens = set(candidate.split())
    query_tokens = [tok for tok in normalized_query.split() if len(tok) >= 2]
    if query_tokens and all(tok in candidate_tokens for tok in query_tokens):
        return 74 if len(query_tokens) >= 2 else 68
    if any(word.startswith(normalized_query) for word in candidate_tokens):
        return 52
    if len(normalized_query) >= 4 and normalized_query in candidate:
        return 40
    return 0


def _build_strategies() -> tuple[_StrategyProfile, ...]:
    return (
        _StrategyProfile(
            label="Direct",
            cost_fn=lambda edge, is_transfer: (
                (float(edge.estimated_minutes) + (edge.distance_meters / 1000.0) * 0.45)
                * (0.55 if edge.is_community_traced else 1.0)
                + (5.0 if is_transfer else 0.0)
            ),
        ),
    )


def _collect_distinct_itineraries(
    *,
    origin_matches: Sequence[StopZoneNode],
    destination_slugs: set[str],
    stop_by_slug: dict[str, StopZoneNode],
    adjacency: dict[str, list[GraphEdge]],
    strategies: Sequence[_StrategyProfile],
    max_results: int,
) -> list[ItineraryOption]:
    if origin_matches[0].slug in destination_slugs or max_results < 1:
        return []
    origin_slugs = [stop.slug for stop in origin_matches]
    candidate_paths = _gather_strategy_paths(origin_slugs, destination_slugs, adjacency, strategies)
    if not candidate_paths:
        return []
    primary_edges = candidate_paths[0][1]
    return [_collapse_to_direct_itinerary(primary_edges, stop_by_slug)]


def _gather_strategy_paths(
    origin_slugs: Sequence[str],
    destination_slugs: set[str],
    adjacency: dict[str, list[GraphEdge]],
    strategies: Sequence[_StrategyProfile],
) -> list[tuple[str, list[GraphEdge]]]:
    paths: list[tuple[str, list[GraphEdge]]] = []
    priority_edge = _find_direct_priority_edge(origin_slugs, destination_slugs, adjacency)
    if priority_edge is not None:
        paths.append(("Direct", [priority_edge]))
    for strategy in strategies:
        path_edges = _run_dijkstra(origin_slugs, destination_slugs, adjacency, strategy.cost_fn)
        if path_edges:
            paths.append((strategy.label, path_edges))
    return paths


def _find_direct_priority_edge(
    origin_slugs: Sequence[str],
    destination_slugs: set[str],
    adjacency: dict[str, list[GraphEdge]],
) -> GraphEdge | None:
    priced_direct: GraphEdge | None = None
    for origin_slug in origin_slugs:
        for edge in adjacency.get(origin_slug, []):
            if edge.leg_kind != "transit" or edge.destination_slug not in destination_slugs:
                continue
            if edge.is_community_traced:
                return edge
            if priced_direct is None and (edge.fare_max > 0 or bool(edge.callout_label.strip())):
                priced_direct = edge
    return priced_direct


def _collapse_to_direct_itinerary(
    edges: Sequence[GraphEdge],
    stop_by_slug: dict[str, StopZoneNode],
) -> ItineraryOption:
    if len(edges) == 1:
        return _build_itinerary("Direct", edges, stop_by_slug)
    first_edge = edges[0]
    last_edge = edges[-1]
    transit_edges = [edge for edge in edges if edge.leg_kind == "transit"]
    all_priced = bool(transit_edges) and all(edge.fare_max > 0 for edge in transit_edges)
    total_fare_min = sum(edge.fare_min for edge in transit_edges) if all_priced else 0
    total_fare_max = sum(edge.fare_max for edge in transit_edges) if all_priced else 0
    total_minutes = sum(edge.estimated_minutes for edge in edges)
    merged_modes = tuple(
        dict.fromkeys(mode for edge in transit_edges for mode in edge.vehicle_modes)
    ) or ("bus",)
    direct_leg = RouteLeg(
        leg_kind="transit",
        origin_name=stop_by_slug[first_edge.origin_slug].name,
        destination_name=stop_by_slug[last_edge.destination_slug].name,
        corridor_slug=None,
        callout_label="",
        vehicle_modes=merged_modes,
        fare_min=total_fare_min,
        fare_max=total_fare_max,
        estimated_minutes=total_minutes,
        boarding_hint=stop_by_slug[first_edge.origin_slug].boarding_hint,
    )
    return ItineraryOption(
        strategy_label="Direct",
        total_fare_min=total_fare_min,
        total_fare_max=total_fare_max,
        total_minutes=total_minutes,
        transfer_count=0,
        legs=(direct_leg,),
    )


def _run_dijkstra(
    origin_slugs: Sequence[str],
    destination_slugs: set[str],
    adjacency: dict[str, list[GraphEdge]],
    cost_fn: Callable[[GraphEdge, bool], float],
) -> list[GraphEdge]:
    frontier: list[tuple[float, int, str, list[GraphEdge]]] = []
    best_cost: dict[str, float] = {}
    sequence_counter = 0
    for origin_slug in origin_slugs:
        best_cost[origin_slug] = 0.0
        heapq.heappush(frontier, (0.0, sequence_counter, origin_slug, []))
        sequence_counter += 1
    while frontier:
        current_cost, _, current_slug, path_edges = heapq.heappop(frontier)
        if current_slug in destination_slugs and path_edges:
            return path_edges
        if current_cost <= best_cost.get(current_slug, float("inf")):
            sequence_counter = _expand_neighbors(
                current_cost,
                current_slug,
                path_edges,
                adjacency,
                cost_fn,
                best_cost,
                frontier,
                sequence_counter,
            )
    return []


def _expand_neighbors(
    current_cost: float,
    current_slug: str,
    path_edges: list[GraphEdge],
    adjacency: dict[str, list[GraphEdge]],
    cost_fn: Callable[[GraphEdge, bool], float],
    best_cost: dict[str, float],
    frontier: list[tuple[float, int, str, list[GraphEdge]]],
    sequence_counter: int,
) -> int:
    for edge in adjacency.get(current_slug, []):
        is_transfer = bool(path_edges) and edge.leg_kind == "transit"
        next_cost = current_cost + cost_fn(edge, is_transfer)
        if next_cost < best_cost.get(edge.destination_slug, float("inf")):
            best_cost[edge.destination_slug] = next_cost
            heapq.heappush(
                frontier,
                (next_cost, sequence_counter, edge.destination_slug, [*path_edges, edge]),
            )
            sequence_counter += 1
    return sequence_counter


def _build_itinerary(
    strategy_label: str,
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
        )
        for edge in edges
    )
    transit_legs = sum(1 for leg in legs if leg.leg_kind == "transit")
    return ItineraryOption(
        strategy_label=strategy_label,
        total_fare_min=sum(leg.fare_min for leg in legs),
        total_fare_max=sum(leg.fare_max for leg in legs),
        total_minutes=sum(leg.estimated_minutes for leg in legs),
        transfer_count=max(0, transit_legs - 1),
        legs=legs,
    )
