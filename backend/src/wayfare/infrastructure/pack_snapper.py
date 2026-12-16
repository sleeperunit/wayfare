"""Build-time City Pack road-snapping compiler using OpenStreetMap / OSRM."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import jsonschema
from shapely.geometry import LineString, Point

from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import CoordinatePair
from wayfare.infrastructure.road_router import (
    DEFAULT_SIMPLIFY_DEGREES,
    RoadRouteResult,
    fetch_road_route_geometry,
    snap_point_to_road,
)

JsonDict = dict[str, object]
MAX_UNSNAPPED_STOP_METERS = 35.0

# Shaping points (lon, lat) ensuring corridors stay on their true commuter trunk roads
CORRIDOR_SHAPING_WAYPOINTS: dict[tuple[str, str], tuple[CoordinatePair, ...]] = {
    ("isi-gate", "umudike-mouau"): ((7.515335, 5.517524),),
    ("umudike-mouau", "isi-gate"): ((7.515335, 5.517524),),
    ("rumuokoro", "waterlines"): ((6.988191, 4.842148), (7.005391, 4.832599)),
    ("waterlines", "rumuokoro"): ((7.005391, 4.832599), (6.988191, 4.842148)),
    ("rumuokoro", "mile-1-park"): ((6.988188, 4.822784), (6.993663, 4.805561)),
    ("mile-1-park", "rumuokoro"): ((6.993663, 4.805561), (6.988188, 4.822784)),
    ("mile-3-park", "rumuokoro"): ((6.988188, 4.822784),),
    ("rumuokoro", "mile-3-park"): ((6.988188, 4.822784),),
    ("ada-george", "mile-3-park"): ((6.979800, 4.835500),),
    ("mile-3-park", "ada-george"): ((6.979800, 4.835500),),
}


async def snap_all_packs_in_directory(
    packs_dir: Path,
    *,
    osrm_base_url: str = "https://router.project-osrm.org",
) -> list[str]:
    """Snap landmarks and seed_corridors across all City Pack JSON files to optimal roads."""
    schema_payload, raw_packs = await asyncio.to_thread(_read_packs_and_schema, packs_dir)
    async with httpx.AsyncClient(timeout=14.0) as http_client:
        canonical_stops = await _snap_canonical_stops(raw_packs, osrm_base_url, http_client)
        updated_names: list[str] = []
        for pack_path, pack_data in raw_packs:
            await _snap_single_pack(
                pack_data, canonical_stops, osrm_base_url, http_client, schema_payload
            )
            await asyncio.to_thread(_write_pack_json, pack_path, pack_data)
            updated_names.append(pack_path.name)
    return updated_names


def _read_packs_and_schema(packs_dir: Path) -> tuple[JsonDict, list[tuple[Path, JsonDict]]]:
    schema_path = packs_dir / "schema" / "city_pack.schema.json"
    schema_payload: JsonDict = json.loads(schema_path.read_text(encoding="utf-8"))
    pack_files = sorted(packs_dir.glob("*.json"))
    raw_packs = [(path, json.loads(path.read_text(encoding="utf-8"))) for path in pack_files]
    return schema_payload, raw_packs


def _write_pack_json(pack_path: Path, pack_data: JsonDict) -> None:
    formatted = json.dumps(pack_data, indent=2, ensure_ascii=False) + "\n"
    pack_path.write_text(formatted, encoding="utf-8")


async def _snap_canonical_stops(
    raw_packs: list[tuple[Path, JsonDict]],
    base_url: str,
    client: httpx.AsyncClient,
) -> dict[str, CoordinatePair]:
    unique_stops: dict[str, CoordinatePair] = {}
    for _, pack_data in raw_packs:
        landmarks = pack_data.get("landmarks")
        if not isinstance(landmarks, list):
            continue
        for landmark in landmarks:
            if isinstance(landmark, dict):
                slug = str(landmark["slug"])
                coords = (float(landmark["longitude"]), float(landmark["latitude"]))
                unique_stops.setdefault(slug, coords)

    snapped_map: dict[str, CoordinatePair] = {}
    for slug, (lon, lat) in sorted(unique_stops.items()):
        snapped = await snap_point_to_road(
            lon, lat, base_url=base_url, timeout_seconds=10.0, client=client
        )
        if snapped is not None and snapped[1] > MAX_UNSNAPPED_STOP_METERS:
            snapped_map[slug] = snapped[0]
        else:
            snapped_map[slug] = (round(lon, 6), round(lat, 6))
        await asyncio.sleep(0.06)
    return snapped_map


async def _snap_single_pack(
    pack_data: JsonDict,
    canonical_stops: dict[str, CoordinatePair],
    base_url: str,
    client: httpx.AsyncClient,
    schema_payload: JsonDict,
) -> None:
    landmarks = pack_data.get("landmarks")
    assert isinstance(landmarks, list)
    for landmark in landmarks:
        assert isinstance(landmark, dict)
        slug = str(landmark["slug"])
        lon_val, lat_val = canonical_stops[slug]
        landmark["longitude"] = lon_val
        landmark["latitude"] = lat_val

    pack_id = str(pack_data.get("pack_id", ""))
    corridors = pack_data.get("seed_corridors")
    assert isinstance(corridors, list)
    for corridor in corridors:
        assert isinstance(corridor, dict)
        await _snap_corridor_entry(corridor, canonical_stops, pack_id, base_url, client)
        await asyncio.sleep(0.08)

    _recompute_pack_bbox(pack_data, landmarks, corridors)
    jsonschema.validate(instance=pack_data, schema=schema_payload)


async def _snap_corridor_entry(
    corridor: JsonDict,
    canonical_stops: dict[str, CoordinatePair],
    pack_id: str,
    base_url: str,
    client: httpx.AsyncClient,
) -> None:
    origin_slug = str(corridor["origin_slug"])
    dest_slug = str(corridor["destination_slug"])
    mid_raw = corridor.get("intermediate_stop_slugs", [])
    mid_slugs = [str(item) for item in mid_raw] if isinstance(mid_raw, list) else []
    stop_waypoints = [canonical_stops[slug] for slug in (origin_slug, *mid_slugs, dest_slug)]

    routed = await _fetch_clean_bidirectional_trunk(
        origin_slug, dest_slug, canonical_stops, base_url, client
    )
    if routed is None or len(routed.coordinates) < 2:
        return
    pinned = _pin_stop_vertices(routed.coordinates, stop_waypoints)
    corridor["coordinates"] = [[lon, lat] for lon, lat in pinned]
    corridor["estimated_minutes"] = _estimate_transit_minutes(
        routed.distance_meters, routed.duration_seconds, len(mid_slugs), pack_id
    )


async def _fetch_clean_bidirectional_trunk(
    origin_slug: str,
    dest_slug: str,
    canonical_stops: dict[str, CoordinatePair],
    base_url: str,
    client: httpx.AsyncClient,
) -> RoadRouteResult | None:
    origin_pt = canonical_stops[origin_slug]
    dest_pt = canonical_stops[dest_slug]
    fwd_hints = CORRIDOR_SHAPING_WAYPOINTS.get((origin_slug, dest_slug), ())
    rev_hints = CORRIDOR_SHAPING_WAYPOINTS.get((dest_slug, origin_slug), tuple(reversed(fwd_hints)))
    fwd = await fetch_road_route_geometry(
        [origin_pt, *fwd_hints, dest_pt],
        base_url=base_url,
        timeout_seconds=12.0,
        simplify_tolerance=DEFAULT_SIMPLIFY_DEGREES,
        client=client,
    )
    rev = await fetch_road_route_geometry(
        [dest_pt, *rev_hints, origin_pt],
        base_url=base_url,
        timeout_seconds=12.0,
        simplify_tolerance=DEFAULT_SIMPLIFY_DEGREES,
        client=client,
    )
    if fwd is None:
        return _reverse_route_result(rev) if rev is not None else None
    if rev is not None and (
        (fwd.uturn_count > rev.uturn_count) or (fwd.distance_meters > rev.distance_meters * 1.12)
    ):
        return _reverse_route_result(rev)
    return fwd


def _reverse_route_result(route: RoadRouteResult) -> RoadRouteResult:
    return RoadRouteResult(
        coordinates=list(reversed(route.coordinates)),
        distance_meters=route.distance_meters,
        duration_seconds=route.duration_seconds,
        uturn_count=route.uturn_count,
    )


def _estimate_transit_minutes(
    distance_meters: float,
    osrm_seconds: float,
    intermediate_count: int,
    pack_id: str,
) -> int:
    osrm_mins = max(distance_meters / 1000.0 * 1.05, osrm_seconds / 60.0)
    if "corridor" in pack_id or distance_meters >= 25_000.0:
        est = round(osrm_mins * 1.25 + 6.0 + intermediate_count * 2.0)
        return max(25, min(180, est))
    est = round(osrm_mins * 1.45 + 3.0 + intermediate_count * 1.5)
    return max(5, min(90, est))


def _pin_stop_vertices(
    road_coords: list[CoordinatePair],
    waypoints: list[CoordinatePair],
) -> list[CoordinatePair]:
    """Ensure origin, intermediate stops, and destination are exact vertices along the road."""
    coords = list(road_coords)
    coords[0] = waypoints[0]
    coords[-1] = waypoints[-1]
    for wp_lon, wp_lat in waypoints[1:-1]:
        coords = _pin_or_insert_waypoint(coords, (wp_lon, wp_lat))
    return coords


def _pin_or_insert_waypoint(
    coords: list[CoordinatePair],
    waypoint: CoordinatePair,
) -> list[CoordinatePair]:
    wp_lon, wp_lat = waypoint
    if len(coords) >= 3:
        near_idx = min(
            range(1, len(coords) - 1),
            key=lambda idx: haversine_meters(wp_lat, wp_lon, coords[idx][1], coords[idx][0]),
        )
        if haversine_meters(wp_lat, wp_lon, coords[near_idx][1], coords[near_idx][0]) <= 35.0:
            coords[near_idx] = waypoint
            return coords
    wp_point = Point(wp_lon, wp_lat)
    best_seg = 0
    best_dist = float("inf")
    for idx in range(len(coords) - 1):
        seg_line = LineString([coords[idx], coords[idx + 1]])
        seg_proj = seg_line.interpolate(seg_line.project(wp_point))
        dist = haversine_meters(wp_lat, wp_lon, seg_proj.y, seg_proj.x)
        if dist < best_dist:
            best_dist = dist
            best_seg = idx
    if best_dist <= 150.0:
        return [*coords[: best_seg + 1], waypoint, *coords[best_seg + 1 :]]
    return coords


def _recompute_pack_bbox(
    pack_data: JsonDict,
    landmarks: list[object],
    corridors: list[object],
) -> None:
    lons: list[float] = []
    lats: list[float] = []
    for landmark in landmarks:
        if isinstance(landmark, dict):
            lons.append(float(str(landmark["longitude"])))
            lats.append(float(str(landmark["latitude"])))
    for corridor in corridors:
        if isinstance(corridor, dict) and isinstance(corridor.get("coordinates"), list):
            coords_list = corridor["coordinates"]
            assert isinstance(coords_list, list)
            for pair in coords_list:
                if isinstance(pair, list) and len(pair) == 2:
                    lons.append(float(pair[0]))
                    lats.append(float(pair[1]))
    pack_data["bounding_box"] = {
        "min_lon": round(min(lons) - 0.02, 4),
        "min_lat": round(min(lats) - 0.02, 4),
        "max_lon": round(max(lons) + 0.02, 4),
        "max_lat": round(max(lats) + 0.02, 4),
    }
