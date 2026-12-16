"""Async OSRM road-network routing and GPS road-snapping adapter."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

import httpx
from shapely.geometry import LineString

from wayfare.domain.models import CoordinatePair, TracePoint

DEFAULT_SIMPLIFY_DEGREES = 0.000072  # ~8 meters at equatorial latitudes
TRACE_SIMPLIFY_DEGREES = 0.000035  # ~3.8 meters for user-traced city street turns
USER_AGENT_HEADER = {"User-Agent": "wayfare-open-transit/0.1 (ODbL-1.0)"}


@dataclass(frozen=True, slots=True)
class RoadRouteResult:
    """Snapped road polyline, driving distance, duration, and U-turn count from OSRM."""

    coordinates: list[CoordinatePair]
    distance_meters: float
    duration_seconds: float
    uturn_count: int = 0


def simplify_road_coordinates(
    coordinates: Sequence[CoordinatePair],
    tolerance_degrees: float = DEFAULT_SIMPLIFY_DEGREES,
) -> list[CoordinatePair]:
    """Simplify a dense road polyline (~8m tolerance) while preserving road curves."""
    if len(coordinates) <= 2:
        return [(round(lon, 6), round(lat, 6)) for lon, lat in coordinates]
    simplified = LineString(coordinates).simplify(tolerance_degrees, preserve_topology=False)
    raw_pairs = list(simplified.coords)
    if len(raw_pairs) < 2:
        raw_pairs = [coordinates[0], coordinates[-1]]
    return [(round(float(pair[0]), 6), round(float(pair[1]), 6)) for pair in raw_pairs]


def compute_waypoint_bearings(waypoints: Sequence[CoordinatePair]) -> list[int]:
    """Compute forward compass azimuths (0..359 deg) so divided highways snap the right lane."""
    count = len(waypoints)
    if count < 2:
        return [0] * count
    azimuths: list[int] = []
    for idx in range(count):
        prev_pt = waypoints[max(0, idx - 1)]
        next_pt = waypoints[min(count - 1, idx + 1)]
        azimuths.append(_azimuth_degrees(prev_pt, next_pt))
    return azimuths


async def snap_point_to_road(
    longitude: float,
    latitude: float,
    *,
    base_url: str = "https://router.project-osrm.org",
    timeout_seconds: float = 5.0,
    client: httpx.AsyncClient | None = None,
) -> tuple[CoordinatePair, float] | None:
    """Snap a single (lon, lat) point to the nearest drivable road centerline."""
    url = f"{base_url.rstrip('/')}/nearest/v1/driving/{longitude:.6f},{latitude:.6f}?number=1"
    payload = await _get_json(url, timeout_seconds=timeout_seconds, client=client)
    if payload is None:
        return None
    waypoints = payload.get("waypoints")
    if not isinstance(waypoints, list) or not waypoints:
        return None
    first_wp = waypoints[0]
    if not isinstance(first_wp, dict):
        return None
    loc = first_wp.get("location")
    dist = first_wp.get("distance", 0.0)
    if not isinstance(loc, list) or len(loc) != 2:
        return None
    snapped: CoordinatePair = (round(float(loc[0]), 6), round(float(loc[1]), 6))
    return snapped, float(dist)


async def fetch_road_route_geometry(
    waypoints: Sequence[CoordinatePair],
    *,
    base_url: str = "https://router.project-osrm.org",
    timeout_seconds: float = 4.0,
    simplify_tolerance: float = DEFAULT_SIMPLIFY_DEGREES,
    client: httpx.AsyncClient | None = None,
) -> RoadRouteResult | None:
    """Fetch optimal zero-U-turn road geometry across ordered (lon, lat) waypoints."""
    if len(waypoints) < 2:
        return None
    bearing_result = await _query_directional_route(
        waypoints, base_url, timeout_seconds, simplify_tolerance, client
    )
    plain_result = await _query_plain_route(
        waypoints, base_url, timeout_seconds, simplify_tolerance, client
    )
    return _pick_optimal_road_route(bearing_result, plain_result)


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
    parsed = _parse_best_entry(payload, DEFAULT_SIMPLIFY_DEGREES, key_name="matchings")
    return parsed.coordinates if parsed is not None else None


async def _query_directional_route(
    waypoints: Sequence[CoordinatePair],
    base_url: str,
    timeout_seconds: float,
    simplify_tolerance: float,
    client: httpx.AsyncClient | None,
) -> RoadRouteResult | None:
    coord_str = ";".join(f"{lon:.6f},{lat:.6f}" for lon, lat in waypoints)
    azimuths = compute_waypoint_bearings(waypoints)
    last_index = len(waypoints) - 1
    bearings = ";".join(
        f"{azimuth},{80 if index in (0, last_index) else 105}"
        for index, azimuth in enumerate(azimuths)
    )
    radiuses = ";".join(
        "120" if index in (0, last_index) else "500" for index in range(len(waypoints))
    )
    url = (
        f"{base_url.rstrip('/')}/route/v1/driving/{coord_str}"
        "?overview=full&geometries=geojson&steps=true&alternatives=true&continue_straight=true"
        f"&bearings={bearings}&radiuses={radiuses}"
    )
    payload = await _get_json(url, timeout_seconds=timeout_seconds, client=client)
    return _parse_best_entry(payload, simplify_tolerance, key_name="routes")


async def _query_plain_route(
    waypoints: Sequence[CoordinatePair],
    base_url: str,
    timeout_seconds: float,
    simplify_tolerance: float,
    client: httpx.AsyncClient | None,
) -> RoadRouteResult | None:
    coord_str = ";".join(f"{lon:.6f},{lat:.6f}" for lon, lat in waypoints)
    url = (
        f"{base_url.rstrip('/')}/route/v1/driving/{coord_str}"
        "?overview=full&geometries=geojson&steps=true&alternatives=true&continue_straight=true"
    )
    payload = await _get_json(url, timeout_seconds=timeout_seconds, client=client)
    return _parse_best_entry(payload, simplify_tolerance, key_name="routes")


def _pick_optimal_road_route(
    directional: RoadRouteResult | None,
    plain: RoadRouteResult | None,
) -> RoadRouteResult | None:
    candidates = [item for item in (directional, plain) if item is not None]
    if not candidates:
        return None
    # Penalize each divided-highway U-turn by 2.5 km equivalent so direct lanes always win
    return min(
        candidates,
        key=lambda res: res.distance_meters + res.uturn_count * 2500.0,
    )


def _azimuth_degrees(origin: CoordinatePair, target: CoordinatePair) -> int:
    lon1, lat1 = math.radians(origin[0]), math.radians(origin[1])
    lon2, lat2 = math.radians(target[0]), math.radians(target[1])
    delta_lon = lon2 - lon1
    sin_term = math.sin(delta_lon) * math.cos(lat2)
    cos_term = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(
        delta_lon
    )
    return round((math.degrees(math.atan2(sin_term, cos_term)) + 360.0) % 360.0) % 360


def _downsample_trace(points: Sequence[TracePoint], max_points: int) -> list[TracePoint]:
    if len(points) <= max_points:
        return list(points)
    step = max(1, (len(points) - 1) // (max_points - 1))
    sampled = [points[idx] for idx in range(0, len(points) - 1, step)]
    sampled.append(points[-1])
    return sampled


def _parse_best_entry(
    payload: dict[str, object] | None,
    simplify_tolerance: float,
    *,
    key_name: str,
) -> RoadRouteResult | None:
    if payload is None or payload.get("code") != "Ok":
        return None
    entries = payload.get(key_name)
    if not isinstance(entries, list) or not entries:
        return None
    parsed = [
        result
        for entry in entries
        if isinstance(entry, dict)
        and (result := _entry_to_route_result(entry, simplify_tolerance)) is not None
    ]
    if not parsed:
        return None
    return min(parsed, key=lambda res: res.distance_meters + res.uturn_count * 2500.0)


def _entry_to_route_result(
    entry: dict[str, object],
    simplify_tolerance: float,
) -> RoadRouteResult | None:
    geom = entry.get("geometry")
    if not isinstance(geom, dict):
        return None
    raw_coords = geom.get("coordinates")
    if not isinstance(raw_coords, list) or len(raw_coords) < 2:
        return None
    pairs: list[CoordinatePair] = [
        (float(item[0]), float(item[1]))
        for item in raw_coords
        if isinstance(item, list) and len(item) >= 2
    ]
    if len(pairs) < 2:
        return None
    return RoadRouteResult(
        coordinates=simplify_road_coordinates(pairs, simplify_tolerance),
        distance_meters=float(str(entry.get("distance", 0.0))),
        duration_seconds=float(str(entry.get("duration", 0.0))),
        uturn_count=_count_entry_uturns(entry),
    )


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
        if response.status_code != 200:
            return None
        body = response.json()
        return body if isinstance(body, dict) else None
    except (httpx.HTTPError, ValueError):
        return None
