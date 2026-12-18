"""Build-time City Pack road-snapping compiler using OpenStreetMap / OSRM."""

from __future__ import annotations

import asyncio
import json
from itertools import pairwise
from pathlib import Path

import httpx
import jsonschema

from wayfare.domain.models import CoordinatePair
from wayfare.infrastructure.road_router import fetch_road_route_geometry

JsonDict = dict[str, object]

# Hints belong to directed legs between consecutive stops, not to the return trip.
CORRIDOR_SHAPING_WAYPOINTS: dict[tuple[str, str], tuple[CoordinatePair, ...]] = {
    ("isi-gate", "umudike-mouau"): ((7.515335, 5.517524),),
    ("umudike-mouau", "isi-gate"): ((7.515335, 5.517524),),
    ("rumuokoro", "rumuola"): ((6.988191, 4.842148),),
    ("rumuola", "rumuokoro"): ((6.988191, 4.842148),),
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
    """Route seed corridors without moving the landmarks riders use for boarding."""
    schema_payload, raw_packs = await asyncio.to_thread(_read_packs_and_schema, packs_dir)
    async with httpx.AsyncClient(timeout=14.0) as http_client:
        updated_names: list[str] = []
        for pack_path, pack_data in raw_packs:
            await _snap_single_pack(pack_data, osrm_base_url, http_client, schema_payload)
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


async def _snap_single_pack(
    pack_data: JsonDict,
    base_url: str,
    client: httpx.AsyncClient,
    schema_payload: JsonDict,
) -> None:
    landmarks = pack_data.get("landmarks")
    assert isinstance(landmarks, list)
    canonical_stops: dict[str, CoordinatePair] = {}
    for landmark in landmarks:
        assert isinstance(landmark, dict)
        canonical_stops[str(landmark["slug"])] = (
            float(landmark["longitude"]),
            float(landmark["latitude"]),
        )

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
    destination_slug = str(corridor["destination_slug"])
    intermediate_slugs = corridor.get("intermediate_stop_slugs", [])
    assert isinstance(intermediate_slugs, list)
    stop_slugs = [origin_slug, *intermediate_slugs, destination_slug]
    waypoints = [canonical_stops[origin_slug]]
    for start_slug, end_slug in pairwise(stop_slugs):
        waypoints.extend(CORRIDOR_SHAPING_WAYPOINTS.get((start_slug, end_slug), ()))
        waypoints.append(canonical_stops[end_slug])

    routed = await fetch_road_route_geometry(
        waypoints, base_url=base_url, timeout_seconds=12.0, client=client
    )
    if routed is None or len(routed.coordinates) < 2:
        return
    corridor["coordinates"] = [[lon, lat] for lon, lat in routed.coordinates]
    corridor["estimated_minutes"] = _estimate_transit_minutes(
        routed.distance_meters, routed.duration_seconds, len(intermediate_slugs), pack_id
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
