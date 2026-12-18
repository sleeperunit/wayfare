"""Resolve commuter text labels to stop zones and create/match road-aligned corridors."""

from __future__ import annotations

import hashlib
import re
from datetime import UTC, datetime

import h3
from geoalchemy2.elements import WKTElement
from geoalchemy2.shape import to_shape
from shapely.geometry import LineString, Point
from sqlalchemy import Select, false, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from wayfare.domain.geometry_utils import polyline_length_meters
from wayfare.domain.models import CoordinatePair
from wayfare.infrastructure.orm_models import CorridorRecord, StopZoneRecord
from wayfare.infrastructure.repositories.custom_stop_repository import (
    find_stop_zone,
    resolve_or_create_stop_zone,
)
from wayfare.infrastructure.road_router import fetch_road_route_geometry

INTERCITY_PACK_ID = "ng-rivers-abia-corridor"
NATIONWIDE_PACK_ID = "ng-nationwide"
RIVERS_ABIA_PACKS = frozenset({"ng-rivers-ph", "ng-abia-umuahia", INTERCITY_PACK_ID})


async def match_or_create_corridor_by_labels(
    session: AsyncSession,
    *,
    origin_label: str,
    destination_label: str,
    vehicle_mode: str | None,
    fare_amount: int,
    origin_coords: CoordinatePair | None = None,
    destination_coords: CoordinatePair | None = None,
    driver_callout: str | None = None,
    preferred_corridor_slug: str | None = None,
    road_routing_enabled: bool = False,
    osrm_base_url: str = "https://router.project-osrm.org",
) -> CorridorRecord | None:
    """Find an exact origin->destination corridor or create a road-snapped one."""
    stop_rows = list((await session.scalars(select(StopZoneRecord))).all())
    origin_stop = await resolve_or_create_stop_zone(session, stop_rows, origin_label, origin_coords)
    dest_stop = await resolve_or_create_stop_zone(
        session, stop_rows, destination_label, destination_coords
    )
    if origin_stop is None or dest_stop is None or origin_stop.slug == dest_stop.slug:
        return None
    corridors = await _load_all_corridors(session)
    existing = _find_directed(corridors, origin_stop.slug, dest_stop.slug, preferred_corridor_slug)
    if existing is not None:
        _apply_optional_driver_callout(existing, driver_callout)
        return existing
    return await _create_crowdsourced_corridor(
        session,
        stop_rows=stop_rows,
        existing_corridors=corridors,
        origin_stop=origin_stop,
        dest_stop=dest_stop,
        vehicle_mode=vehicle_mode,
        fare_amount=fare_amount,
        driver_callout=driver_callout,
        road_routing_enabled=road_routing_enabled,
        osrm_base_url=osrm_base_url,
    )


def _find_directed(
    corridors: list[CorridorRecord],
    origin_slug: str,
    dest_slug: str,
    preferred_slug: str | None,
) -> CorridorRecord | None:
    matching = [
        corridor
        for corridor in corridors
        if corridor.origin_stop.slug == origin_slug and corridor.destination_stop.slug == dest_slug
    ]
    if not matching:
        return None
    return next((route for route in matching if route.slug == preferred_slug), matching[0])


def _apply_optional_driver_callout(
    corridor: CorridorRecord,
    driver_callout: str | None,
) -> None:
    cleaned_callout = (driver_callout or "").strip()
    if cleaned_callout:
        corridor.callout_label = cleaned_callout


async def _load_all_corridors(session: AsyncSession) -> list[CorridorRecord]:
    stmt = select(CorridorRecord).options(
        joinedload(CorridorRecord.origin_stop),
        joinedload(CorridorRecord.destination_stop),
    )
    return list((await session.scalars(stmt)).all())


def resolve_stop_pair_by_labels(
    stop_rows: list[StopZoneRecord],
    origin_label: str,
    destination_label: str,
    *,
    origin_coords: CoordinatePair | None = None,
    destination_coords: CoordinatePair | None = None,
) -> tuple[StopZoneRecord | None, StopZoneRecord | None]:
    """Resolve both labels without creating stops or consulting corridor connectivity."""
    return (
        find_stop_zone(stop_rows, origin_label, origin_coords),
        find_stop_zone(stop_rows, destination_label, destination_coords),
    )


def select_corridors_by_labels(
    stop_rows: list[StopZoneRecord],
    origin_label: str,
    destination_label: str,
    *,
    origin_coords: CoordinatePair | None = None,
    destination_coords: CoordinatePair | None = None,
) -> Select[CorridorRecord]:
    """Restrict fare and trace queries to the exact directed pair, including pack copies."""
    origin, destination = resolve_stop_pair_by_labels(
        stop_rows,
        origin_label,
        destination_label,
        origin_coords=origin_coords,
        destination_coords=destination_coords,
    )
    if origin is None or destination is None or origin.slug == destination.slug:
        return select(CorridorRecord).where(false())
    return select(CorridorRecord).where(
        CorridorRecord.origin_stop.has(StopZoneRecord.slug == origin.slug),
        CorridorRecord.destination_stop.has(StopZoneRecord.slug == destination.slug),
    )


async def _create_crowdsourced_corridor(
    session: AsyncSession,
    *,
    stop_rows: list[StopZoneRecord],
    existing_corridors: list[CorridorRecord],
    origin_stop: StopZoneRecord,
    dest_stop: StopZoneRecord,
    vehicle_mode: str | None,
    fare_amount: int,
    driver_callout: str | None,
    road_routing_enabled: bool,
    osrm_base_url: str,
) -> CorridorRecord:
    target_pack_id = _choose_target_pack(origin_stop, dest_stop, stop_rows)
    pack_origin = await _ensure_stop_in_pack(session, stop_rows, origin_stop, target_pack_id)
    pack_dest = await _ensure_stop_in_pack(session, stop_rows, dest_stop, target_pack_id)
    road_coords = await _resolve_corridor_road_path(
        pack_origin=pack_origin,
        pack_dest=pack_dest,
        existing_corridors=existing_corridors,
        road_routing_enabled=road_routing_enabled,
        osrm_base_url=osrm_base_url,
    )
    corridor = _instantiate_corridor_record(
        target_pack_id=target_pack_id,
        pack_origin=pack_origin,
        pack_dest=pack_dest,
        road_coords=road_coords,
        vehicle_mode=vehicle_mode,
        fare_amount=fare_amount,
        driver_callout=driver_callout,
    )
    session.add(corridor)
    await session.flush()
    return corridor


def _instantiate_corridor_record(
    *,
    target_pack_id: str,
    pack_origin: StopZoneRecord,
    pack_dest: StopZoneRecord,
    road_coords: list[CoordinatePair],
    vehicle_mode: str | None,
    fare_amount: int,
    driver_callout: str | None = None,
) -> CorridorRecord:
    dist_km = max(1.0, polyline_length_meters(road_coords) / 1000.0)
    raw_mins = dist_km * 2.2 if dist_km <= 18.0 else 12.0 + dist_km * 1.05
    est_minutes = max(6, min(960, round(raw_mins)))
    has_fare = fare_amount > 0
    fare_low = max(50, int(round(fare_amount * 0.9 / 50.0) * 50)) if has_fare else 0
    fare_mid = fare_amount if has_fare else 0
    fare_high = max(fare_amount, int(round(fare_amount * 1.1 / 50.0) * 50)) if has_fare else 0
    line_wkt = "LINESTRING(" + ", ".join(f"{lon} {lat}" for lon, lat in road_coords) + ")"
    h3_cells = list(dict.fromkeys(h3.latlng_to_cell(lat, lon, 8) for lon, lat in road_coords))
    return CorridorRecord(
        pack_id=target_pack_id,
        slug=_build_corridor_slug(pack_origin.slug, pack_dest.slug),
        origin_stop_id=pack_origin.stop_id,
        destination_stop_id=pack_dest.stop_id,
        origin_stop=pack_origin,
        destination_stop=pack_dest,
        callout_label=(driver_callout or "").strip(),
        vehicle_modes=[vehicle_mode] if vehicle_mode is not None else [],
        path_geom=WKTElement(line_wkt, srid=4326),
        h3_cells_res8=h3_cells,
        off_peak_fare_min=fare_low,
        off_peak_fare_max=fare_mid,
        peak_fare_min=fare_mid,
        peak_fare_max=fare_high,
        headway_minutes=10,
        estimated_minutes=est_minutes,
        confirmation_count=1,
        verification_status="crowdsourced" if has_fare else "seeded",
        confidence_score=0.65 if has_fare else 0.5,
        updated_at=datetime.now(UTC),
    )


async def _resolve_corridor_road_path(
    *,
    pack_origin: StopZoneRecord,
    pack_dest: StopZoneRecord,
    existing_corridors: list[CorridorRecord],
    road_routing_enabled: bool,
    osrm_base_url: str,
) -> list[CoordinatePair]:
    origin_pt = _point_coords(pack_origin)
    dest_pt = _point_coords(pack_dest)
    if road_routing_enabled:
        routed = await fetch_road_route_geometry([origin_pt, dest_pt], base_url=osrm_base_url)
        if routed is not None and len(routed.coordinates) >= 2:
            return routed.coordinates
    stitched = _stitch_existing_road_corridors(existing_corridors, pack_origin.slug, pack_dest.slug)
    return stitched if len(stitched) >= 2 else [origin_pt, dest_pt]


def _stitch_existing_road_corridors(
    corridors: list[CorridorRecord],
    origin_slug: str,
    dest_slug: str,
) -> list[CoordinatePair]:
    """BFS/shortest-hop stitch over existing road-snapped corridor polylines."""
    adj: dict[str, list[tuple[str, list[CoordinatePair]]]] = {}
    for corr in corridors:
        shape = to_shape(corr.path_geom)
        if not isinstance(shape, LineString):
            continue
        pts = [(round(float(lon), 6), round(float(lat), 6)) for lon, lat in shape.coords]
        u_slug = corr.origin_stop.slug
        v_slug = corr.destination_stop.slug
        adj.setdefault(u_slug, []).append((v_slug, pts))

    queue: list[tuple[str, list[CoordinatePair]]] = [(origin_slug, [])]
    visited = {origin_slug}
    while queue:
        curr_slug, acc_coords = queue.pop(0)
        if curr_slug == dest_slug and len(acc_coords) >= 2:
            return acc_coords
        for next_slug, seg_coords in adj.get(curr_slug, []):
            if next_slug not in visited:
                visited.add(next_slug)
                has_shared_vertex = bool(acc_coords) and acc_coords[-1] == seg_coords[0]
                merged = [*acc_coords, *(seg_coords[1:] if has_shared_vertex else seg_coords)]
                queue.append((next_slug, merged))
    return []


def _choose_target_pack(
    origin_stop: StopZoneRecord,
    dest_stop: StopZoneRecord,
    stop_rows: list[StopZoneRecord],
) -> str:
    if origin_stop.pack_id == dest_stop.pack_id:
        return origin_stop.pack_id
    if origin_stop.pack_id in RIVERS_ABIA_PACKS and dest_stop.pack_id in RIVERS_ABIA_PACKS:
        return INTERCITY_PACK_ID
    available_packs = {row.pack_id for row in stop_rows}
    if NATIONWIDE_PACK_ID in available_packs:
        return NATIONWIDE_PACK_ID
    if INTERCITY_PACK_ID in available_packs:
        return INTERCITY_PACK_ID
    return origin_stop.pack_id


async def _ensure_stop_in_pack(
    session: AsyncSession,
    stop_rows: list[StopZoneRecord],
    source_stop: StopZoneRecord,
    target_pack_id: str,
) -> StopZoneRecord:
    if source_stop.pack_id == target_pack_id:
        return source_stop
    for row in stop_rows:
        if row.pack_id == target_pack_id and row.slug == source_stop.slug:
            return row
    lon_val, lat_val = _point_coords(source_stop)
    cloned = StopZoneRecord(
        pack_id=target_pack_id,
        slug=source_stop.slug,
        name=source_stop.name,
        aliases=list(source_stop.aliases),
        zone_name=source_stop.zone_name,
        boarding_hint=source_stop.boarding_hint,
        centroid=WKTElement(f"POINT({lon_val} {lat_val})", srid=4326),
        radius_meters=source_stop.radius_meters,
        h3_cell_res8=source_stop.h3_cell_res8,
    )
    session.add(cloned)
    await session.flush()
    stop_rows.append(cloned)
    return cloned


def _point_coords(stop: StopZoneRecord) -> tuple[float, float]:
    shape = to_shape(stop.centroid)
    assert isinstance(shape, Point)
    return float(shape.x), float(shape.y)


def _build_corridor_slug(origin_slug: str, dest_slug: str) -> str:
    raw = f"user-{origin_slug}-to-{dest_slug}"
    cleaned = re.sub(r"[^a-z0-9-]+", "-", raw.lower()).strip("-")
    if len(cleaned) <= 96 and "-to-" not in origin_slug and "-to-" not in dest_slug:
        return cleaned
    # Truncating the destination can discard the only difference between two pinned stops.
    endpoints = f"{origin_slug}\0{dest_slug}".encode()
    digest = hashlib.blake2s(endpoints, digest_size=10).hexdigest()
    return f"{cleaned[:75].rstrip('-')}-{digest}"
