"""Persist commuter-traced route polylines and ping riders in the affected area."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

import h3
from geoalchemy2.elements import WKTElement
from geoalchemy2.shape import to_shape
from shapely.geometry import Point
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from wayfare.domain.geometry_utils import haversine_meters, polyline_length_meters
from wayfare.domain.models import CoordinatePair, VehicleMode
from wayfare.infrastructure.orm_models import (
    AnonymousDeviceRecord,
    CorridorRecord,
    PushOutboxRecord,
    StopZoneRecord,
)
from wayfare.infrastructure.repositories.corridor_matching import (
    match_or_create_corridor_by_labels,
)
from wayfare.infrastructure.repositories.custom_stop_repository import (
    resolve_or_create_stop_zone,
)
from wayfare.infrastructure.road_router import TRACE_SIMPLIFY_DEGREES, fetch_road_route_geometry


@dataclass(frozen=True, slots=True)
class TraceEditCommand:
    """Validated inputs to update a corridor line and notify nearby commuters."""

    editor_device_id: UUID
    corridor_slug: str | None
    origin_label: str
    destination_label: str
    waypoints: list[CoordinatePair]
    snap_to_roads: bool
    road_routing_enabled: bool
    osrm_base_url: str
    origin_coords: CoordinatePair | None = None
    destination_coords: CoordinatePair | None = None


async def apply_traced_corridor_geometry(
    session: AsyncSession,
    command: TraceEditCommand,
) -> tuple[CorridorRecord | None, list[CoordinatePair], int]:
    """Update a corridor's road geometry from traced waypoints and enqueue area pings."""
    corridor = await _resolve_target_corridor(session, command)
    if corridor is None:
        return None, [], 0
    resolved_coords = await _resolve_traced_coordinates(corridor, command)
    now_utc = datetime.now(UTC)
    _update_corridor_geometry(corridor, resolved_coords, now_utc)
    await session.flush()
    pinged_count = await _enqueue_area_route_update_pings(
        session, corridor, command.editor_device_id
    )
    return corridor, resolved_coords, pinged_count


async def list_recent_route_updates(
    session: AsyncSession,
    *,
    zone_slugs: list[str] | None = None,
    since_minutes: int = 180,
    limit: int = 6,
) -> list[CorridorRecord]:
    """Return corridors recently traced/refined by commuters in matching zones."""
    cutoff = datetime.now(UTC) - timedelta(minutes=since_minutes)
    stmt = (
        select(CorridorRecord)
        .where(
            CorridorRecord.verification_status == "community_traced",
            CorridorRecord.updated_at >= cutoff,
        )
        .options(
            joinedload(CorridorRecord.origin_stop),
            joinedload(CorridorRecord.destination_stop),
        )
        .order_by(CorridorRecord.updated_at.desc())
        .limit(limit * 2)
    )
    rows = list((await session.scalars(stmt)).all())
    if not zone_slugs:
        return rows[:limit]
    allowed = set(zone_slugs)
    filtered = [
        row
        for row in rows
        if row.origin_stop.slug in allowed or row.destination_stop.slug in allowed
    ]
    return filtered[:limit]


async def _resolve_target_corridor(
    session: AsyncSession,
    command: TraceEditCommand,
) -> CorridorRecord | None:
    stop_rows = list((await session.scalars(select(StopZoneRecord))).all())
    origin_stop = await resolve_or_create_stop_zone(
        session, stop_rows, command.origin_label, command.origin_coords
    )
    destination_stop = await resolve_or_create_stop_zone(
        session, stop_rows, command.destination_label, command.destination_coords
    )
    if command.corridor_slug and origin_stop is not None and destination_stop is not None:
        found = await _find_corridor_by_slug(session, command.corridor_slug)
        if (
            found is not None
            and found.origin_stop.slug == origin_stop.slug
            and found.destination_stop.slug == destination_stop.slug
        ):
            return found
    return await match_or_create_corridor_by_labels(
        session,
        origin_label=command.origin_label,
        destination_label=command.destination_label,
        vehicle_mode=VehicleMode.BUS.value,
        fare_amount=0,
        origin_coords=command.origin_coords,
        destination_coords=command.destination_coords,
        road_routing_enabled=command.road_routing_enabled,
        osrm_base_url=command.osrm_base_url,
    )


async def _find_corridor_by_slug(
    session: AsyncSession,
    corridor_slug: str,
) -> CorridorRecord | None:
    stmt = (
        select(CorridorRecord)
        .where(CorridorRecord.slug == corridor_slug)
        .options(
            joinedload(CorridorRecord.origin_stop),
            joinedload(CorridorRecord.destination_stop),
        )
    )
    return await session.scalar(stmt)


async def _resolve_traced_coordinates(
    corridor: CorridorRecord,
    command: TraceEditCommand,
) -> list[CoordinatePair]:
    origin_point = _resolve_endpoint_coord(command.origin_coords, corridor.origin_stop)
    destination_point = _resolve_endpoint_coord(
        command.destination_coords, corridor.destination_stop
    )
    _relocate_custom_stop_if_moved(corridor.destination_stop, command.destination_coords)
    interior = _filter_interior_waypoints(command.waypoints, origin_point, destination_point)
    anchored = [origin_point, *interior, destination_point]
    deduped = _dedupe_adjacent_points(anchored)
    if command.snap_to_roads and command.road_routing_enabled:
        snapped = await fetch_road_route_geometry(
            deduped,
            base_url=command.osrm_base_url,
            simplify_tolerance=TRACE_SIMPLIFY_DEGREES,
        )
        if snapped is not None and len(snapped.coordinates) >= 2:
            snapped_coords = list(snapped.coordinates)
            snapped_coords[0] = origin_point
            snapped_coords[-1] = destination_point
            return snapped_coords
    return deduped


def _resolve_endpoint_coord(
    override_coord: CoordinatePair | None,
    fallback_stop: StopZoneRecord,
) -> CoordinatePair:
    if override_coord is not None:
        return round(float(override_coord[0]), 6), round(float(override_coord[1]), 6)
    return _stop_lon_lat(fallback_stop)


def _relocate_custom_stop_if_moved(
    stop_record: StopZoneRecord,
    updated_coord: CoordinatePair | None,
) -> None:
    if updated_coord is None or not stop_record.slug.startswith("user-stop-"):
        return
    lon_coord = round(float(updated_coord[0]), 6)
    lat_coord = round(float(updated_coord[1]), 6)
    current_lon, current_lat = _stop_lon_lat(stop_record)
    if haversine_meters(current_lat, current_lon, lat_coord, lon_coord) <= 10.0:
        return
    stop_record.centroid = WKTElement(f"POINT({lon_coord} {lat_coord})", srid=4326)
    stop_record.h3_cell_res8 = h3.latlng_to_cell(lat_coord, lon_coord, 8)


def _filter_interior_waypoints(
    waypoints: list[CoordinatePair],
    origin_point: CoordinatePair,
    destination_point: CoordinatePair,
) -> list[CoordinatePair]:
    interior_points: list[CoordinatePair] = []
    for lon_coord, lat_coord in waypoints:
        rounded_pair = (round(float(lon_coord), 6), round(float(lat_coord), 6))
        near_origin = (
            haversine_meters(origin_point[1], origin_point[0], rounded_pair[1], rounded_pair[0])
            < 25.0
        )
        near_destination = (
            haversine_meters(
                destination_point[1], destination_point[0], rounded_pair[1], rounded_pair[0]
            )
            < 25.0
        )
        if not near_origin and not near_destination:
            interior_points.append(rounded_pair)
    return interior_points


def _update_corridor_geometry(
    corridor: CorridorRecord,
    coordinates: list[CoordinatePair],
    now_utc: datetime,
) -> None:
    line_wkt = "LINESTRING(" + ", ".join(f"{lon} {lat}" for lon, lat in coordinates) + ")"
    h3_cells = list(dict.fromkeys(h3.latlng_to_cell(lat, lon, 8) for lon, lat in coordinates))
    dist_km = max(1.0, polyline_length_meters(coordinates) / 1000.0)
    raw_mins = dist_km * 2.1 if dist_km <= 18.0 else 10.0 + dist_km * 1.1
    corridor.path_geom = WKTElement(line_wkt, srid=4326)
    corridor.h3_cells_res8 = h3_cells
    corridor.estimated_minutes = max(5, min(960, round(raw_mins)))
    corridor.verification_status = "community_traced"
    corridor.confirmation_count = corridor.confirmation_count + 1
    corridor.updated_at = now_utc


async def _enqueue_area_route_update_pings(
    session: AsyncSession,
    corridor: CorridorRecord,
    editor_device_id: UUID,
) -> int:
    zone_targets = [corridor.origin_stop.slug, corridor.destination_stop.slug]
    cell_targets = list(corridor.h3_cells_res8[:24])
    stmt = (
        select(AnonymousDeviceRecord)
        .where(
            AnonymousDeviceRecord.device_id != editor_device_id,
            AnonymousDeviceRecord.is_surveys_paused.is_(False),
            or_(
                AnonymousDeviceRecord.commute_zone_slugs.overlap(zone_targets),
                AnonymousDeviceRecord.recent_h3_cells.overlap(cell_targets),
            ),
        )
        .limit(40)
    )
    area_devices = list((await session.scalars(stmt)).all())
    origin_name = corridor.origin_stop.name
    dest_name = corridor.destination_stop.name
    for device in area_devices:
        if device.push_endpoint:
            session.add(
                _build_route_ping_outbox(device.device_id, corridor, origin_name, dest_name)
            )
    return len(area_devices)


def _build_route_ping_outbox(
    device_id: UUID,
    corridor: CorridorRecord,
    origin_name: str,
    dest_name: str,
) -> PushOutboxRecord:
    return PushOutboxRecord(
        device_id=device_id,
        topic=f"route-{corridor.slug[:18]}",
        ttl_seconds=3600,
        payload_json={
            "kind": "route_updated",
            "corridor_slug": corridor.slug,
            "pack_id": corridor.pack_id,
            "title": f"Route Updated: {origin_name} -> {dest_name}",
            "body": "A rider in your area traced an updated road path for this transit route.",
            "url": "/",
        },
    )


def _stop_lon_lat(stop: StopZoneRecord) -> CoordinatePair:
    point = to_shape(stop.centroid)
    assert isinstance(point, Point)
    return round(float(point.x), 6), round(float(point.y), 6)


def _dedupe_adjacent_points(points: list[CoordinatePair]) -> list[CoordinatePair]:
    cleaned: list[CoordinatePair] = []
    for pair in points:
        if not cleaned or cleaned[-1] != pair:
            cleaned.append(pair)
    return cleaned if len(cleaned) >= 2 else [points[0], points[-1]]
