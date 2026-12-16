"""Resolve or persist dynamic community StopZoneRecord entries for unseeded places."""

from __future__ import annotations

import re

import h3
from geoalchemy2.elements import WKTElement
from geoalchemy2.shape import to_shape
from shapely.geometry import Point
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import CoordinatePair, StopZoneNode
from wayfare.domain.routing_graph import resolve_stop_candidates
from wayfare.infrastructure.orm_models import StopZoneRecord

DEFAULT_CUSTOM_PACK_ID = "ng-nationwide"
MAX_SEEDED_SNAP_METERS = 2_200.0


async def resolve_or_create_stop_zone(
    session: AsyncSession,
    stop_rows: list[StopZoneRecord],
    label: str,
    coordinates: CoordinatePair | None = None,
) -> StopZoneRecord | None:
    """Find a matching StopZoneRecord or create a community stop when coordinates exist.

    Args:
        session: Active async database session.
        stop_rows: Currently loaded StopZoneRecord rows (mutated on creation).
        label: User-supplied origin or destination place name.
        coordinates: Optional `(longitude, latitude)` coordinate pair.

    Returns:
        Matched or newly persisted `StopZoneRecord`, or `None` if unresolvable.
    """
    cleaned_label = label.strip()
    if not cleaned_label or not stop_rows:
        return None
    matched = _match_existing_stop(stop_rows, cleaned_label, coordinates)
    if matched is not None:
        return matched
    if coordinates is None:
        return None
    return await _persist_custom_stop(session, stop_rows, cleaned_label, coordinates)


def _match_existing_stop(
    stop_rows: list[StopZoneRecord],
    cleaned_label: str,
    coordinates: CoordinatePair | None,
) -> StopZoneRecord | None:
    by_slug: dict[str, StopZoneRecord] = {}
    nodes: list[StopZoneNode] = []
    for record in stop_rows:
        by_slug.setdefault(record.slug, record)
        lon_coord, lat_coord = _extract_lon_lat(record)
        nodes.append(
            StopZoneNode(
                slug=record.slug,
                name=record.name,
                aliases=tuple(record.aliases),
                latitude=lat_coord,
                longitude=lon_coord,
                boarding_hint=record.boarding_hint,
                pack_id=record.pack_id,
            )
        )
    candidates = resolve_stop_candidates(nodes, cleaned_label, limit=1)
    if not candidates:
        return None
    candidate = by_slug.get(candidates[0].slug)
    if candidate is None or coordinates is None:
        return candidate
    cand_lon, cand_lat = _extract_lon_lat(candidate)
    offset_meters = haversine_meters(coordinates[1], coordinates[0], cand_lat, cand_lon)
    is_exact_name = candidate.name.strip().lower() == cleaned_label.lower()
    if is_exact_name or offset_meters <= MAX_SEEDED_SNAP_METERS:
        return candidate
    return None


async def _persist_custom_stop(
    session: AsyncSession,
    stop_rows: list[StopZoneRecord],
    cleaned_label: str,
    coordinates: CoordinatePair,
) -> StopZoneRecord:
    pack_ids = {record.pack_id for record in stop_rows}
    target_pack_id = (
        DEFAULT_CUSTOM_PACK_ID
        if DEFAULT_CUSTOM_PACK_ID in pack_ids
        else (stop_rows[0].pack_id if stop_rows else DEFAULT_CUSTOM_PACK_ID)
    )
    slug = _build_custom_stop_slug(cleaned_label)
    for existing in stop_rows:
        if existing.pack_id == target_pack_id and existing.slug == slug:
            return existing
    lon_coord = round(float(coordinates[0]), 6)
    lat_coord = round(float(coordinates[1]), 6)
    created = StopZoneRecord(
        pack_id=target_pack_id,
        slug=slug,
        name=cleaned_label[:128],
        aliases=[cleaned_label.lower()],
        zone_name="Community Stop",
        boarding_hint=f"Board along main road at {cleaned_label[:96]}",
        centroid=WKTElement(f"POINT({lon_coord} {lat_coord})", srid=4326),
        radius_meters=85.0,
        h3_cell_res8=h3.latlng_to_cell(lat_coord, lon_coord, 8),
    )
    session.add(created)
    await session.flush()
    stop_rows.append(created)
    return created


def _build_custom_stop_slug(cleaned_label: str) -> str:
    slug_tail = re.sub(r"[^a-z0-9]+", "-", cleaned_label.lower()).strip("-")[:48]
    return f"user-stop-{slug_tail or 'place'}"


def _extract_lon_lat(stop: StopZoneRecord) -> CoordinatePair:
    point = to_shape(stop.centroid)
    assert isinstance(point, Point)
    return float(point.x), float(point.y)
