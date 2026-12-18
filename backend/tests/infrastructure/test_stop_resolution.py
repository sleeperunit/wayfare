"""Offline regressions for stop identity, pin tolerance, and directed corridor IDs."""

from __future__ import annotations

import math
from unittest.mock import AsyncMock, Mock

import pytest
from geoalchemy2.elements import WKTElement
from geoalchemy2.shape import to_shape
from shapely.geometry import Point
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.geometry_utils import EARTH_RADIUS_METERS
from wayfare.domain.models import CoordinatePair
from wayfare.infrastructure.orm_models import StopZoneRecord
from wayfare.infrastructure.repositories.corridor_matching import (
    match_or_create_corridor_by_labels,
    resolve_stop_pair_by_labels,
)
from wayfare.infrastructure.repositories.custom_stop_repository import (
    find_stop_zone,
    resolve_or_create_stop_zone,
)


@pytest.mark.parametrize("label", ["Market Gate", "market-gate-east", "east market"])
async def test_should_apply_pin_limit_even_to_an_exact_name_slug_or_alias(label: str) -> None:
    market = _stop("market-gate-east", "Market Gate", (7.0, 5.0), ["east market"])
    stops = [market]
    nearby = (7.0, 5.0 + math.degrees(24.99 / EARTH_RADIUS_METERS))
    outside = (7.0, 5.0 + math.degrees(25.01 / EARTH_RADIUS_METERS))
    session = AsyncMock(spec=AsyncSession)

    assert await resolve_or_create_stop_zone(session, stops, label, nearby) is market
    assert find_stop_zone(stops, label, outside) is None
    pinned = await resolve_or_create_stop_zone(session, stops, label, outside)

    assert pinned is not None and pinned is not market
    assert pinned.slug.endswith("-5000225-7000000")
    assert len(stops) == 2
    assert to_shape(market.centroid).equals(Point(7.0, 5.0))


async def test_should_reuse_legacy_and_pinned_stops_without_guessing_between_names() -> None:
    original = _stop("user-stop-main-park", "Main Park", (6.7, 5.0))
    stops = [original]
    session = AsyncMock(spec=AsyncSession)
    selected = (7.0, 5.02)

    other = await resolve_or_create_stop_zone(session, stops, "Main Park", selected)
    assert other is not None and other.slug == "user-stop-main-park-5020000-7000000"
    assert await resolve_or_create_stop_zone(session, stops, " MAIN / PARK ", selected) is other
    assert await resolve_or_create_stop_zone(session, stops, "Main Park", (6.7, 5.0)) is original
    assert await resolve_or_create_stop_zone(session, stops, "Main Park") is None
    assert resolve_stop_pair_by_labels(stops, "Main", "Main Park") == (None, None)
    assert resolve_stop_pair_by_labels(
        stops, "Main Park", "Main Park", origin_coords=selected, destination_coords=(6.7, 5.0)
    ) == (other, original)
    assert len(stops) == 2


@pytest.mark.parametrize(
    ("label", "stem"),
    [("  New / ROAD   & Park! ", "new-road-park"), ("---", "place"), ("Ab" * 35, "ab" * 16)],
)
async def test_should_match_javascript_microdegree_rounding_and_label_format(
    label: str, stem: str
) -> None:
    stops = [_stop("market", "Market", (7.0, 5.0))]
    session = AsyncMock(spec=AsyncSession)
    coordinates = (7.0000005, 12.0000005)

    created = await resolve_or_create_stop_zone(session, stops, label, coordinates)

    assert created is not None
    assert created.slug == f"user-stop-{stem}-12000001-7000001"
    assert to_shape(created.centroid).equals(Point(7.000001, 12.000001))
    assert await resolve_or_create_stop_zone(session, stops, label, coordinates) is created
    assert len(stops) == 2


async def test_should_not_reuse_a_different_label_that_collides_after_truncation() -> None:
    session = AsyncMock(spec=AsyncSession)
    stops = [_stop("market", "Market", (7.0, 5.0))]
    prefix = "north" * 10
    first = await resolve_or_create_stop_zone(session, stops, prefix + " gate", (6.7, 5.0))
    other = await resolve_or_create_stop_zone(session, stops, prefix + " park", (6.7, 5.0))

    assert first is not None
    assert other is None
    assert len(stops) == 2


async def test_should_keep_long_corridor_ids_stable_distinct_and_directional() -> None:
    origin = "Central " * 8
    destination = "Interchange " * 6
    start = (6.7, 5.0)
    end = (6.8, 5.1)
    next_end = (6.8, 5.2)

    original = await _corridor_slug(origin, start, destination, end)
    repeated = await _corridor_slug(origin, start, destination, end)
    different_pin = await _corridor_slug(origin, start, destination, next_end)
    reversed_trip = await _corridor_slug(destination, end, origin, start)

    assert original == repeated
    assert len({original, different_pin, reversed_trip}) == 3
    assert all(len(slug) <= 96 for slug in (original, different_pin, reversed_trip))


async def _corridor_slug(
    origin: str, start: CoordinatePair, destination: str, end: CoordinatePair
) -> str:
    session = AsyncMock(spec=AsyncSession)
    stored_stops = Mock()
    stored_stops.all.return_value = [_stop("market", "Market", (7.0, 5.0))]
    stored_corridors = Mock()
    stored_corridors.all.return_value = []
    session.scalars.side_effect = [stored_stops, stored_corridors]
    corridor = await match_or_create_corridor_by_labels(
        session,
        origin_label=origin,
        destination_label=destination,
        origin_coords=start,
        destination_coords=end,
        vehicle_mode="bus",
        fare_amount=500,
    )
    assert corridor is not None
    return corridor.slug


def _stop(
    slug: str, name: str, coordinates: CoordinatePair, aliases: list[str] | None = None
) -> StopZoneRecord:
    longitude, latitude = coordinates
    return StopZoneRecord(
        slug=slug,
        name=name,
        pack_id="ng-nationwide",
        aliases=aliases or [],
        boarding_hint="Board at the gate",
        centroid=WKTElement(f"POINT({longitude} {latitude})", srid=4326),
    )
