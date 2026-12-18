"""Async OSRM road-network routing and GPS road-snapping adapter."""

from __future__ import annotations

import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

import httpx
import structlog
from shapely.geometry import LineString

from wayfare.domain.geometry_utils import (
    compute_waypoint_bearings,
    haversine_meters,
    polyline_length_meters,
)
from wayfare.domain.map_matching import MAX_SNAP_OFFSET_METERS
from wayfare.domain.models import CoordinatePair, TracePoint

_LOGGER = structlog.get_logger(__name__)
DEFAULT_SIMPLIFY_DEGREES = 0.000018  # ~2 m at the equator
TRACE_SIMPLIFY_DEGREES = 0.000009  # ~1 m for rider-traced turns
TRACE_DEADLINE_SECONDS = 6.5  # Leave headroom within the PWA's 7.5-second preview deadline.
MAX_WAYPOINT_SNAP_METERS = 25
_MAX_ACCESS_GAP_METERS = 250  # Display only, never used to snap a pin or save a trace.
USER_AGENT_HEADER = {"User-Agent": "wayfare-open-transit/0.1 (ODbL-1.0)"}


@dataclass(frozen=True, slots=True)
class RoadRouteResult:
    """Snapped road polyline, driving distance, duration, and U-turn count from OSRM."""

    coordinates: list[CoordinatePair]
    distance_meters: float
    duration_seconds: float
    uturn_count: int = 0


@dataclass(frozen=True, slots=True)
class RoadRouteMiss:
    """A confirmed road-network miss, distinct from a temporary provider failure."""

    reason: Literal["no_segment", "no_route"]
    waypoint_index: int | None = None
    road_section: list[CoordinatePair] | None = None


def simplify_road_coordinates(
    coordinates: Sequence[CoordinatePair],
    tolerance_degrees: float = DEFAULT_SIMPLIFY_DEGREES,
) -> list[CoordinatePair]:
    """Simplify a dense road polyline while preserving road curves."""
    if len(coordinates) <= 2:
        return [(round(lon, 6), round(lat, 6)) for lon, lat in coordinates]
    simplified = LineString(coordinates).simplify(tolerance_degrees, preserve_topology=False)
    raw_pairs = list(simplified.coords)
    if len(raw_pairs) < 2:
        raw_pairs = [coordinates[0], coordinates[-1]]
    return [(round(float(pair[0]), 6), round(float(pair[1]), 6)) for pair in raw_pairs]


async def snap_point_to_road(
    longitude: float,
    latitude: float,
    *,
    base_url: str = "https://router.project-osrm.org",
    timeout_seconds: float = 5.0,
    client: httpx.AsyncClient | None = None,
) -> tuple[CoordinatePair, float] | None:
    """Snap a single (lon, lat) point to the nearest drivable road centerline."""
    url = (
        f"{base_url.rstrip('/')}/nearest/v1/driving/{longitude:.6f},{latitude:.6f}"
        f"?number=1&radiuses={MAX_WAYPOINT_SNAP_METERS}"
    )
    payload = await _get_json(url, timeout_seconds=timeout_seconds, client=client)
    if payload is None or payload.get("code") != "Ok":
        return None
    waypoints = payload.get("waypoints")
    if not isinstance(waypoints, list) or not waypoints:
        return None
    return _bounded_snap(waypoints[0], (longitude, latitude), MAX_WAYPOINT_SNAP_METERS)


def trace_request_timeout(point_count: int) -> float:
    """Reserve time for a second, bearing-free attempt only on multi-stop traces."""
    return TRACE_DEADLINE_SECONDS if point_count == 2 else 3.5


async def fetch_road_route_geometry(
    waypoints: Sequence[CoordinatePair],
    *,
    base_url: str = "https://router.project-osrm.org",
    timeout_seconds: float = 4.0,
    simplify_tolerance: float = DEFAULT_SIMPLIFY_DEGREES,
    client: httpx.AsyncClient | None = None,
) -> RoadRouteResult | None:
    """Route through ordered (lon, lat) waypoints without relaxing their snap radius."""
    result = await preview_road_route(
        waypoints,
        base_url=base_url,
        timeout_seconds=timeout_seconds,
        simplify_tolerance=simplify_tolerance,
        client=client,
    )
    return result if isinstance(result, RoadRouteResult) else None


async def preview_road_route(
    waypoints: Sequence[CoordinatePair],
    *,
    base_url: str,
    timeout_seconds: float,
    simplify_tolerance: float,
    include_road_section: bool = False,
    client: httpx.AsyncClient | None = None,
) -> RoadRouteResult | RoadRouteMiss | None:
    """Return directed geometry, a definite provider miss, or None if unavailable."""
    if len(waypoints) < 2:
        return None
    radius = MAX_WAYPOINT_SNAP_METERS
    if include_road_section and len(waypoints) == 2:
        # A single lookup can also find the road-only portion. Reject large gaps on short trips.
        gap_limit = min(_MAX_ACCESS_GAP_METERS, int(polyline_length_meters(waypoints) / 10))
        radius = max(radius, gap_limit)
    url = _route_url(base_url, waypoints, radius)
    directional = None
    # Two pins establish travel order, not the headings of the roads at either end.
    if len(waypoints) > 2:
        payload = await _get_json(
            _with_bearings(url, waypoints), timeout_seconds=timeout_seconds, client=client
        )
        if not payload or payload.get("code") not in ("Ok", "NoSegment", "NoRoute"):
            return None
        directional = _parse_route(payload, waypoints, simplify_tolerance)
        if directional is not None and not directional.uturn_count:
            return directional
    payload = await _get_json(url, timeout_seconds=timeout_seconds, client=client)
    plain = _parse_route(payload, waypoints, simplify_tolerance)
    best = _best_route([directional, plain])
    if best or radius == MAX_WAYPOINT_SNAP_METERS:
        return best or _road_miss(payload, len(waypoints))
    section = _parse_route(payload, waypoints, simplify_tolerance, radius)
    if not section:
        return _road_miss(payload, len(waypoints))
    return _partial_preview(waypoints, section.coordinates)


async def snap_trace_to_roads(
    trace_points: Sequence[TracePoint],
    *,
    base_url: str = "https://router.project-osrm.org",
    timeout_seconds: float = 4.0,
    client: httpx.AsyncClient | None = None,
) -> list[CoordinatePair] | None:
    """Map-match noisy GPS points onto drivable OSM road segments via OSRM /match."""
    if len(trace_points) < 2:
        return None
    sampled = _downsample_trace(trace_points, max_points=60)
    coord_str = ";".join(f"{point.longitude:.6f},{point.latitude:.6f}" for point in sampled)
    url = f"{base_url.rstrip('/')}/match/v1/driving/{coord_str}?overview=full&geometries=geojson"
    payload = await _get_json(url, timeout_seconds=timeout_seconds, client=client)
    if payload is None or payload.get("code") != "Ok":
        return None
    matchings = payload.get("matchings")
    # Split matches are disconnected fragments, not competing whole-trip alternatives.
    if not isinstance(matchings, list) or len(matchings) != 1:
        return None
    requested = [(point.longitude, point.latitude) for point in sampled]
    snapped = _snap_locations(payload.get("tracepoints"), requested, MAX_SNAP_OFFSET_METERS)
    if snapped is None:
        return None
    return _route_coordinates(matchings[0], snapped, TRACE_SIMPLIFY_DEGREES)


def _route_url(base_url: str, waypoints: Sequence[CoordinatePair], radius: int) -> str:
    coordinates = ";".join(f"{lon:.6f},{lat:.6f}" for lon, lat in waypoints)
    radiuses = ";".join([str(radius)] * len(waypoints))
    url = (
        f"{base_url.rstrip('/')}/route/v1/driving/{coordinates}"
        "?overview=full&geometries=geojson&steps=true&continue_straight=true"
        f"&radiuses={radiuses}"
    )
    return f"{url}&alternatives=true" if len(waypoints) == 2 else url


def _with_bearings(url: str, waypoints: Sequence[CoordinatePair]) -> str:
    last_index = len(waypoints) - 1
    bearings = ";".join(
        f"{azimuth},{80 if index in (0, last_index) else 105}"
        for index, azimuth in enumerate(compute_waypoint_bearings(waypoints))
    )
    return f"{url}&bearings={bearings}"


def _road_miss(payload: dict[str, object] | None, count: int) -> RoadRouteMiss | None:
    if not payload:
        return None
    if payload.get("code") == "NoRoute":
        return RoadRouteMiss("no_route")
    if payload.get("code") != "NoSegment":
        return None
    # OSRM reports the zero-based index in prose. Never echo upstream text or guess a pin.
    match = re.fullmatch(
        r"Could not find a matching segment for coordinate ([0-9]{1,3})",
        str(payload.get("message")),
    )
    index = int(match[1]) if match else None
    return RoadRouteMiss("no_segment", index if index is not None and index < count else None)


def _bounded_snap(
    waypoint: object, requested: CoordinatePair, limit_meters: float
) -> tuple[CoordinatePair, float] | None:
    if not isinstance(waypoint, dict):
        return None
    location = _coordinate_pair(waypoint.get("location"))
    if location is None:
        return None
    offset = haversine_meters(requested[1], requested[0], location[1], location[0])
    distance = waypoint.get("distance", offset)
    if not isinstance(distance, int | float) or not 0 <= distance <= limit_meters:
        return None
    if offset > limit_meters:
        return None
    return location, float(distance)


def _coordinate_pair(raw: object) -> CoordinatePair | None:
    if not isinstance(raw, list) or len(raw) != 2:
        return None
    longitude, latitude = raw
    if not isinstance(longitude, int | float) or not isinstance(latitude, int | float):
        return None
    if not (-180 <= longitude <= 180 and -90 <= latitude <= 90):
        return None
    return round(float(longitude), 6), round(float(latitude), 6)


def _snap_locations(
    waypoints: object, requested: Sequence[CoordinatePair], limit_meters: float
) -> list[CoordinatePair] | None:
    if not isinstance(waypoints, list) or len(waypoints) != len(requested):
        return None
    locations: list[CoordinatePair] = []
    for waypoint, target in zip(waypoints, requested, strict=True):
        snapped = _bounded_snap(waypoint, target, limit_meters)
        if snapped is None:
            return None
        locations.append(snapped[0])
    return locations


def _partial_preview(
    pins: Sequence[CoordinatePair], section: list[CoordinatePair]
) -> RoadRouteMiss | None:
    gaps = [
        index
        for index, point in enumerate((section[0], section[-1]))
        if polyline_length_meters((pins[index], point)) > MAX_WAYPOINT_SNAP_METERS
    ]
    if not gaps:
        return None
    return RoadRouteMiss("no_segment", gaps[0] if len(gaps) == 1 else None, section)


def _downsample_trace(points: Sequence[TracePoint], max_points: int) -> list[TracePoint]:
    if len(points) <= max_points:
        return list(points)
    return [points[index * (len(points) - 1) // (max_points - 1)] for index in range(max_points)]


def _parse_route(
    payload: dict[str, object] | None,
    requested: Sequence[CoordinatePair],
    simplify_tolerance: float,
    limit_meters: int = MAX_WAYPOINT_SNAP_METERS,
) -> RoadRouteResult | None:
    if payload is None or payload.get("code") != "Ok":
        return None
    entries = payload.get("routes")
    snapped = _snap_locations(payload.get("waypoints"), requested, limit_meters)
    if not isinstance(entries, list) or snapped is None:
        return None
    return _best_route(
        [
            _entry_to_route_result(entry, snapped, simplify_tolerance)
            for entry in entries
            if isinstance(entry, dict)
        ]
    )


def _best_route(candidates: list[RoadRouteResult | None]) -> RoadRouteResult | None:
    return min(
        (route for route in candidates if route is not None),
        key=lambda route: route.distance_meters + route.uturn_count * 2500.0,
        default=None,
    )


def _entry_to_route_result(
    entry: dict[str, object],
    snapped: list[CoordinatePair],
    simplify_tolerance: float,
) -> RoadRouteResult | None:
    coordinates = _route_coordinates(entry, snapped, simplify_tolerance)
    distance = entry.get("distance")
    duration = entry.get("duration")
    if coordinates is None or not isinstance(distance, int | float):
        return None
    if not isinstance(duration, int | float) or not 0 < distance < math.inf:
        return None
    if not 0 <= duration < math.inf:
        return None
    return RoadRouteResult(
        coordinates=coordinates,
        distance_meters=distance,
        duration_seconds=duration,
        uturn_count=_count_entry_uturns(entry),
    )


def _route_coordinates(
    entry: object, snapped: list[CoordinatePair], tolerance: float
) -> list[CoordinatePair] | None:
    geometry = entry.get("geometry") if isinstance(entry, dict) else None
    raw_coords = geometry.get("coordinates") if isinstance(geometry, dict) else None
    if not isinstance(raw_coords, list) or len(raw_coords) < 2:
        return None
    pairs: list[CoordinatePair] = []
    for raw_pair in raw_coords:
        pair = _coordinate_pair(raw_pair)
        if pair is None:
            return None
        pairs.append(pair)
    if pairs[0] != snapped[0] or pairs[-1] != snapped[-1]:
        return None

    # Full OSRM overviews contain the snapped leg boundaries. Never invent a missing vertex.
    coordinates = [pairs[0]]
    start = 0
    for waypoint in snapped[1:-1]:
        try:
            end = pairs.index(waypoint, start)
        except ValueError:
            return None
        coordinates.extend(simplify_road_coordinates(pairs[start : end + 1], tolerance)[1:])
        start = end
    coordinates.extend(simplify_road_coordinates(pairs[start:], tolerance)[1:])
    return coordinates


def _count_entry_uturns(entry: dict[str, object]) -> int:
    legs = entry.get("legs")
    if not isinstance(legs, list):
        return 0
    total = 0
    for leg in legs:
        steps = leg.get("steps") if isinstance(leg, dict) else None
        if not isinstance(steps, list):
            continue
        for step in steps:
            maneuver = step.get("maneuver") if isinstance(step, dict) else None
            modifier = str(maneuver.get("modifier", "")) if isinstance(maneuver, dict) else ""
            if "uturn" in modifier:
                total += 1
    return total


async def _get_json(
    url: str,
    *,
    timeout_seconds: float,
    client: httpx.AsyncClient | None,
) -> dict[str, object] | None:
    try:
        if client is not None:
            response = await client.get(url, headers=USER_AGENT_HEADER, timeout=timeout_seconds)
        else:
            async with httpx.AsyncClient(timeout=timeout_seconds) as temp_client:
                response = await temp_client.get(url, headers=USER_AGENT_HEADER)
        # OSRM can report NoSegment as HTTP 400 when a bearing excludes the nearby lane.
        if response.status_code not in (200, 400):
            _LOGGER.warning("road_provider_http_error", status=response.status_code)
            return None
        body = response.json()
        if not isinstance(body, dict):
            return None
        if response.status_code == 400 and body.get("code") not in ("NoSegment", "NoRoute"):
            _LOGGER.warning("road_provider_rejected_request", status=response.status_code)
            return None
        return body
    except (httpx.HTTPError, ValueError) as failure:
        _LOGGER.warning("road_provider_unavailable", error_type=type(failure).__name__)
        return None
