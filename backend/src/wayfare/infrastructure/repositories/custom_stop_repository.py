"""Resolve or persist dynamic community StopZoneRecord entries for unseeded places."""

from __future__ import annotations

import math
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
MAX_STOP_OFFSET_METERS = 25.0
_MICRODEGREES = 1_000_000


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
    matched = find_stop_zone(stop_rows, cleaned_label, coordinates)
    if matched is not None:
        return matched
    if coordinates is None:
        return None
    return await _persist_custom_stop(session, stop_rows, cleaned_label, coordinates)


def find_stop_zone(
    stop_rows: list[StopZoneRecord],
    label: str,
    coordinates: CoordinatePair | None = None,
) -> StopZoneRecord | None:
    """Resolve an exact stop identity within the supplied (longitude, latitude) pin radius."""
    by_slug: dict[str, StopZoneRecord] = {}
    nodes: list[StopZoneNode] = []
    for record in stop_rows:
        node = to_stop_node(record)
        if coordinates is not None and not _within_pin(coordinates, node.longitude, node.latitude):
            continue
        by_slug.setdefault(record.slug, record)
        nodes.append(node)
    candidates = resolve_stop_candidates(nodes, label)
    return by_slug[candidates[0].slug] if candidates else None


def to_stop_node(record: StopZoneRecord) -> StopZoneNode:
    """Project a stored stop into the shared route and label resolution model."""
    longitude, latitude = _extract_lon_lat(record)
    return StopZoneNode(
        slug=record.slug,
        name=record.name,
        aliases=tuple(record.aliases),
        latitude=latitude,
        longitude=longitude,
        boarding_hint=record.boarding_hint,
        pack_id=record.pack_id,
    )


def _within_pin(coordinates: CoordinatePair, longitude: float, latitude: float) -> bool:
    offset = haversine_meters(coordinates[1], coordinates[0], latitude, longitude)
    return offset <= MAX_STOP_OFFSET_METERS


async def _persist_custom_stop(
    session: AsyncSession,
    stop_rows: list[StopZoneRecord],
    cleaned_label: str,
    coordinates: CoordinatePair,
) -> StopZoneRecord | None:
    pack_ids = {record.pack_id for record in stop_rows}
    target_pack_id = (
        DEFAULT_CUSTOM_PACK_ID
        if DEFAULT_CUSTOM_PACK_ID in pack_ids
        else (stop_rows[0].pack_id if stop_rows else DEFAULT_CUSTOM_PACK_ID)
    )
    lon_units, lat_units = _microdegrees(coordinates[0]), _microdegrees(coordinates[1])
    slug = _build_custom_stop_slug(cleaned_label, lat_units, lon_units)
    existing = next((record for record in stop_rows if record.slug == slug), None)
    if existing is not None:
        # A truncated prefix alone is not proof that two labels identify the same place.
        if existing.name.casefold() != cleaned_label.casefold():
            return None
        return existing if _within_pin(coordinates, *_extract_lon_lat(existing)) else None
    lon_coord = lon_units / _MICRODEGREES
    lat_coord = lat_units / _MICRODEGREES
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


def _microdegrees(degrees: float) -> int:
    # JavaScript Math.round breaks half ties towards positive infinity, not to even.
    return math.floor(degrees * _MICRODEGREES + 0.5)


def _build_custom_stop_slug(cleaned_label: str, lat_units: int, lon_units: int) -> str:
    # Leave room in VARCHAR(64) for both signed microdegree coordinates.
    slug_tail = re.sub(r"[^a-z0-9]+", "-", cleaned_label.lower()).strip("-")[:32]
    return f"user-stop-{slug_tail or 'place'}-{lat_units}-{lon_units}"


def _extract_lon_lat(stop: StopZoneRecord) -> CoordinatePair:
    point = to_shape(stop.centroid)
    assert isinstance(point, Point)
    return float(point.x), float(point.y)
