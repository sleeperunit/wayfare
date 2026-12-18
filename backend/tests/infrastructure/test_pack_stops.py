"""Offline coverage of seed declarations shared by bundles and route search."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

from geoalchemy2.elements import WKTElement
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.infrastructure.orm_models import CityPackRecord, CorridorRecord, StopZoneRecord
from wayfare.infrastructure.pack_compiler import compile_offline_bundle
from wayfare.infrastructure.pack_loader import upsert_city_pack
from wayfare.infrastructure.repositories.transit_repository import load_routing_inputs
from wayfare.transport.routers.packs import list_available_packs

_PACK_PATH = Path(__file__).resolve().parents[3] / "packs" / "ng-rivers-ph.json"
_CORRIDOR = "ph-rumuokoro-waterlines"


async def test_should_share_ordered_declarations_without_exposing_the_pack_index() -> None:
    pack, stops, corridor = _records()
    session = _session(pack, stops, corridor)
    await upsert_city_pack(session, _payload())

    bundle, etag = compile_offline_bundle(pack, stops, [corridor])
    session = _session(pack, stops, corridor)
    _, edges, _ = await load_routing_inputs(session)
    listing = await list_available_packs(session)

    assert edges[0].intermediate_stop_slugs == ("rumuola", "gra-junction")
    assert _bundle_stops(bundle) == ["rumuola", "gra-junction"]
    metadata = listing[0]["metadata"]
    assert isinstance(metadata, dict)
    assert set(metadata) == {"country_code", "bounding_box", "vehicle_modes"}
    assert bundle["metadata"] == metadata

    await upsert_city_pack(_session(pack, stops, corridor), _payload(clear_stops=True))
    updated, updated_etag = compile_offline_bundle(pack, stops, [corridor])
    assert _bundle_stops(updated) == []
    assert updated_etag != etag


async def test_should_not_reapply_seed_service_or_geometry_to_a_community_trace() -> None:
    pack, stops, corridor = _records()
    corridor.verification_status = "community_traced"
    traced_path = WKTElement("LINESTRING(6.9985 4.86705,7.009962 4.815535)", srid=4326)
    corridor.path_geom = traced_path
    corridor.h3_cells_res8 = ["trace-cell"]
    corridor.estimated_minutes = 47
    corridor.vehicle_modes = ["bus"]
    corridor.off_peak_fare_min = corridor.peak_fare_max = 500
    corridor.callout_label = "Waterlines"
    corridor.headway_minutes = 5

    await upsert_city_pack(_session(pack, stops, corridor), _payload())
    bundle, _ = compile_offline_bundle(pack, stops, [corridor])
    _, edges, _ = await load_routing_inputs(_session(pack, stops, corridor), pack.pack_id)

    assert corridor.path_geom is traced_path
    assert corridor.h3_cells_res8 == ["trace-cell"]
    assert edges[0].estimated_minutes == 47
    assert edges[0].intermediate_stop_slugs == ()
    assert _bundle_stops(bundle) == []


async def test_should_treat_legacy_pack_metadata_as_endpoint_only() -> None:
    pack, stops, corridor = _records()
    await upsert_city_pack(_session(pack, stops, corridor), _payload())
    pack.metadata_json = {"country_code": "NG"}

    bundle, _ = compile_offline_bundle(pack, stops, [corridor])
    _, edges, _ = await load_routing_inputs(_session(pack, stops, corridor), pack.pack_id)

    assert _bundle_stops(bundle) == []
    assert edges[0].intermediate_stop_slugs == ()


def _payload(*, clear_stops: bool = False) -> dict[str, object]:
    pack = json.loads(_PACK_PATH.read_text(encoding="utf-8"))
    route = next(route for route in pack["seed_corridors"] if route["slug"] == _CORRIDOR)
    if clear_stops:
        route["intermediate_stop_slugs"] = []
    return {**pack, "seed_corridors": [route]}


def _records() -> tuple[CityPackRecord, list[StopZoneRecord], CorridorRecord]:
    pack = CityPackRecord(pack_id="ng-rivers-ph", metadata_json={})
    stops = [
        StopZoneRecord(stop_id=uuid4(), pack_id=pack.pack_id, slug=landmark["slug"])
        for landmark in json.loads(_PACK_PATH.read_text(encoding="utf-8"))["landmarks"]
    ]
    by_slug = {stop.slug: stop for stop in stops}
    corridor = CorridorRecord(
        pack_id=pack.pack_id,
        corridor_id=uuid4(),
        slug=_CORRIDOR,
        origin_stop=by_slug["rumuokoro"],
        destination_stop=by_slug["waterlines"],
        origin_stop_id=by_slug["rumuokoro"].stop_id,
        destination_stop_id=by_slug["waterlines"].stop_id,
        verification_status="seeded",
        updated_at=datetime.now(UTC),
    )
    return pack, stops, corridor


def _session(
    pack: CityPackRecord, stops: list[StopZoneRecord], corridor: CorridorRecord
) -> AsyncMock:
    session = AsyncMock(spec=AsyncSession)
    session.get.return_value = pack
    session.execute.return_value = [(pack.pack_id, pack.metadata_json)]
    session.scalars.side_effect = [
        Mock(all=Mock(return_value=rows)) for rows in (stops, [corridor], [pack])
    ]
    return session


def _bundle_stops(bundle: dict[str, object]) -> list[str]:
    corridors = bundle["corridors"]
    assert isinstance(corridors, list)
    slugs = corridors[0]["intermediate_stop_slugs"]
    assert isinstance(slugs, list)
    return slugs
