"""Offline road accuracy regressions using OSRM-shaped HTTP responses."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from geoalchemy2.elements import WKTElement
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import InvalidTraceError
from wayfare.domain.models import CoordinatePair, SnappedTrace, TracePoint
from wayfare.infrastructure import pack_snapper, road_router
from wayfare.infrastructure.orm_models import CorridorRecord, StopZoneRecord
from wayfare.infrastructure.repositories import (
    corridor_matching,
    route_trace_repository,
    transit_repository,
)
from wayfare.transport.routers import trips

_OSRM_URL = "https://osrm.example.test"
_ORIGIN = (7.0, 5.0)
_VIA = (7.005, 5.0)
_DESTINATION = (7.01, 5.0)


@pytest.mark.parametrize("is_return", [False, True])
async def test_should_route_each_direction_through_ordered_stops_and_its_own_hints(
    is_return: bool,
) -> None:
    stops = {
        "rumuokoro": (6.9985, 4.86705),
        "rumuola": (7.005391, 4.832599),
        "gra-junction": (7.00652, 4.823309),
        "waterlines": (7.009962, 4.815535),
    }
    slugs = list(stops)
    expected = [stops[slugs[0]], (6.988191, 4.842148), *list(stops.values())[1:]]
    if is_return:
        slugs.reverse()
        expected.reverse()
    corridor: dict[str, object] = {
        "origin_slug": slugs[0],
        "intermediate_stop_slugs": slugs[1:-1],
        "destination_slug": slugs[-1],
    }
    road = [(round(lon + 0.00005, 6), lat) for lon, lat in expected]

    def route(request: httpx.Request) -> httpx.Response:
        assert _requested_points(request) == expected
        assert request.url.params.get("alternatives") != "true"
        return _route_response(road, road)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as client:
        await pack_snapper._snap_corridor_entry(corridor, stops, "city", _OSRM_URL, client)

    assert corridor["coordinates"] == [list(pair) for pair in road]
    assert stops["rumuola"] == (7.005391, 4.832599)


async def test_should_keep_seed_geometry_and_time_when_only_the_return_route_exists() -> None:
    original: dict[str, object] = {
        "origin_slug": "start",
        "destination_slug": "end",
        "coordinates": [_ORIGIN, _VIA, _DESTINATION],
        "estimated_minutes": 11,
    }
    corridor = original.copy()

    def no_forward_route(request: httpx.Request) -> httpx.Response:
        assert _requested_points(request) == [_ORIGIN, _DESTINATION]
        assert request.url.params["alternatives"] == "true"
        return httpx.Response(400, json={"code": "NoRoute"})

    stops = {"start": _ORIGIN, "end": _DESTINATION}
    async with httpx.AsyncClient(transport=httpx.MockTransport(no_forward_route)) as client:
        await pack_snapper._snap_corridor_entry(corridor, stops, "city", _OSRM_URL, client)

    assert corridor == original


async def test_should_keep_collinear_stops_and_small_turns_on_bounded_plain_fallback() -> None:
    waypoints = [_ORIGIN, _VIA, _DESTINATION]
    road = [_ORIGIN, _VIA, (7.007, 5.00003), _DESTINATION]

    def route(request: httpx.Request) -> httpx.Response:
        assert _requested_points(request) == waypoints
        assert request.url.params["radiuses"] == "25;25;25"
        if "bearings" in request.url.params:
            return httpx.Response(400, json={"code": "NoSegment"})
        return _route_response(waypoints, road)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as client:
        result = await road_router.fetch_road_route_geometry(waypoints, client=client)

    assert result is not None
    assert result.coordinates == road


@pytest.mark.parametrize("is_far", [False, True])
async def test_should_allow_raw_fallback_only_for_preview_when_road_is_too_far(
    monkeypatch: pytest.MonkeyPatch, is_far: bool
) -> None:
    taps = [_ORIGIN, (7.00015, 5.0), _DESTINATION]
    road = [(7.0, 5.00005), (7.00015, 5.00005), (7.01, 5.00005)]
    if is_far:
        road[1] = (7.00015, 5.004)
    expected = taps if is_far else road
    app = FastAPI()
    app.state.settings = SimpleNamespace(road_routing_enabled=True, osrm_base_url=_OSRM_URL)
    app.include_router(trips.routes_router)
    command = route_trace_repository.TraceEditCommand(
        editor_device_id=uuid4(),
        corridor_slug=None,
        origin_label="Start",
        destination_label="End",
        waypoints=taps,
        snap_to_roads=True,
        road_routing_enabled=True,
        osrm_base_url=_OSRM_URL,
    )

    def route(request: httpx.Request) -> httpx.Response:
        assert _requested_points(request) == taps
        return _route_response(road, road)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as provider:
        fetch = partial(road_router.fetch_road_route_geometry, client=provider)
        monkeypatch.setattr(
            trips, "preview_road_route", partial(road_router.preview_road_route, client=provider)
        )
        monkeypatch.setattr(route_trace_repository, "fetch_road_route_geometry", fetch)
        preview = await _preview(app, taps)
        if is_far:
            with pytest.raises(InvalidTraceError):
                await route_trace_repository._resolve_traced_coordinates(_corridor(), command)
        else:
            saved = await route_trace_repository._resolve_traced_coordinates(_corridor(), command)
            assert saved == road

    assert preview == {
        "coordinates": [list(pair) for pair in expected],
        "snapped_to_roads": not is_far,
    }


@pytest.mark.parametrize("distance", [25.1, -1.0, "unknown", None])
async def test_should_reject_unreliable_provider_distances(distance: object) -> None:
    def route(_request: httpx.Request) -> httpx.Response:
        return _route_response([_ORIGIN, _DESTINATION], [_ORIGIN, _DESTINATION], distance)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as client:
        result = await road_router.fetch_road_route_geometry([_ORIGIN, _DESTINATION], client=client)
        nearest = await road_router.snap_point_to_road(*_ORIGIN, client=client)

    assert result is None
    assert nearest is None


@pytest.mark.parametrize("road", [[_ORIGIN, _DESTINATION], [_DESTINATION, _VIA, _ORIGIN]])
async def test_should_not_invent_missing_vertices_or_reverse_bad_geometry(
    road: list[CoordinatePair],
) -> None:
    waypoints = [_ORIGIN, _VIA, _DESTINATION]

    def route(_request: httpx.Request) -> httpx.Response:
        return _route_response(waypoints, road)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as client:
        assert await road_router.fetch_road_route_geometry(waypoints, client=client) is None


@pytest.mark.parametrize("status", [400, 429, 503])
async def test_should_not_retry_invalid_or_rate_limited_routes_without_bearings(
    status: int,
) -> None:
    def rejected(request: httpx.Request) -> httpx.Response:
        assert "bearings" in request.url.params
        return httpx.Response(status, json={"code": "InvalidOptions"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(rejected)) as client:
        result = await road_router.fetch_road_route_geometry(
            [_ORIGIN, _VIA, _DESTINATION], client=client
        )

    assert result is None


@pytest.mark.parametrize(
    ("code", "index", "expected"),
    [
        ("NoSegment", "0", {"failure_reason": "no_segment", "unmatched_waypoint": 0}),
        ("NoSegment", "1", {"failure_reason": "no_segment", "unmatched_waypoint": 1}),
        ("NoSegment", "2", {"failure_reason": "no_segment"}),
        ("NoSegment", "unknown", {"failure_reason": "no_segment"}),
        ("NoRoute", "0", {"failure_reason": "no_route"}),
        ("InvalidQuery", "0", {}),
    ],
)
async def test_should_preserve_both_pins_and_report_only_confirmed_road_misses(
    monkeypatch: pytest.MonkeyPatch, code: str, index: str, expected: dict[str, object]
) -> None:
    taps = [(6.972364, 5.412527), (3.565154, 6.469806)]
    app = FastAPI()
    app.state.settings = SimpleNamespace(road_routing_enabled=True, osrm_base_url=_OSRM_URL)
    app.include_router(trips.routes_router)
    requests: list[httpx.Request] = []

    def miss(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        message = f"Could not find a matching segment for coordinate {index}"
        return httpx.Response(400, json={"code": code, "message": message})

    async with httpx.AsyncClient(transport=httpx.MockTransport(miss)) as provider:
        preview = partial(road_router.preview_road_route, client=provider)
        monkeypatch.setattr(trips, "preview_road_route", preview)
        response = await _preview(app, taps)
    assert response == {
        "coordinates": [list(pin) for pin in taps],
        "snapped_to_roads": False,
        **expected,
    }
    (request,) = requests
    assert _requested_points(request) == taps
    assert request.url.params["radiuses"] == "25;25"
    assert "bearings" not in request.url.params


@pytest.mark.parametrize(
    ("taps", "request_timeout"),
    [([_ORIGIN, _DESTINATION], 6.5), ([_ORIGIN, _VIA, _DESTINATION], 3.5)],
)
async def test_should_keep_preview_pins_but_reject_saves_when_the_routing_deadline_expires(
    monkeypatch: pytest.MonkeyPatch, taps: list[CoordinatePair], request_timeout: float
) -> None:
    command = route_trace_repository.TraceEditCommand(
        editor_device_id=uuid4(),
        corridor_slug=None,
        origin_label="Start",
        destination_label="End",
        waypoints=taps[1:-1],
        destination_coords=taps[-1],
        snap_to_roads=True,
        road_routing_enabled=True,
        osrm_base_url=_OSRM_URL,
    )
    app = FastAPI()
    app.state.settings = SimpleNamespace(road_routing_enabled=True, osrm_base_url=_OSRM_URL)
    app.include_router(trips.routes_router)
    monkeypatch.setattr(trips, "TRACE_DEADLINE_SECONDS", 0.0)
    monkeypatch.setattr(route_trace_repository, "TRACE_DEADLINE_SECONDS", 0.0)

    async def delayed_route(request: httpx.Request) -> httpx.Response:
        assert request.extensions["timeout"]["read"] == request_timeout
        await asyncio.sleep(0)
        return _route_response(taps, taps)

    async with httpx.AsyncClient(transport=httpx.MockTransport(delayed_route)) as provider:
        preview = partial(road_router.preview_road_route, client=provider)
        monkeypatch.setattr(trips, "preview_road_route", preview)
        response = await _preview(app, taps)
        fetch = partial(road_router.fetch_road_route_geometry, client=provider)
        monkeypatch.setattr(route_trace_repository, "fetch_road_route_geometry", fetch)
        with pytest.raises(InvalidTraceError, match="timed out"):
            await route_trace_repository._resolve_traced_coordinates(_corridor(), command)

    assert response == {"coordinates": [list(pin) for pin in taps], "snapped_to_roads": False}


async def test_should_use_one_directed_request_without_inventing_endpoint_headings() -> None:
    taps = [(7.49972, 5.499131), (7.4821, 5.534458)]
    road = [taps[0], (7.488493, 5.507493), taps[1]]
    requests: list[httpx.Request] = []

    def route(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return _route_response(taps, road)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as client:
        result = await road_router.fetch_road_route_geometry(taps, client=client)
    assert result and result.coordinates == road
    (request,) = requests
    assert "bearings" not in request.url.params
    assert request.url.params["alternatives"] == "true"


@pytest.mark.parametrize("is_split", [False, True])
async def test_should_bound_match_samples_and_never_use_a_disconnected_fragment(
    is_split: bool,
) -> None:
    recorded_at = datetime(2026, 1, 1, tzinfo=UTC)
    points = [TracePoint(5.0, 7.0 + index / 10_000, recorded_at) for index in range(118)]

    def match(request: httpx.Request) -> httpx.Response:
        sampled = _requested_points(request)
        assert len(sampled) == 60
        assert sampled[0] == _ORIGIN and sampled[-1] == (7.0117, 5.0)
        geometry = {"coordinates": sampled}
        return httpx.Response(
            200,
            json={
                "code": "Ok",
                "tracepoints": [{"location": pair} for pair in sampled],
                "matchings": [{"geometry": geometry}] * (2 if is_split else 1),
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(match)) as client:
        result = await road_router.snap_trace_to_roads(points, client=client)

    assert (result is None) == is_split


def test_should_only_stitch_stored_corridors_in_their_declared_direction() -> None:
    corridor = _corridor()
    stitch = corridor_matching._stitch_existing_road_corridors
    assert stitch([corridor], "end", "start") == []
    assert stitch([corridor], "start", "end") == [_ORIGIN, _VIA, _DESTINATION]


@pytest.mark.parametrize(
    ("status", "expected"), [("community_traced", "community_traced"), ("seeded", "verified")]
)
async def test_should_keep_community_geometry_protected_after_confirmation(
    status: str, expected: str
) -> None:
    corridor = _corridor()
    corridor.verification_status = status
    session = AsyncMock(spec=AsyncSession)

    session.scalar.return_value = None
    trace = SnappedTrace(corridor.slug, (_ORIGIN, _VIA, _DESTINATION), 1.0, 0.0, ())

    await transit_repository._resolve_and_bump_corridor(session, trace, uuid4(), [corridor])

    assert corridor.confirmation_count == 3
    assert corridor.verification_status == expected


def _requested_points(request: httpx.Request) -> list[CoordinatePair]:
    pairs = request.url.path.rsplit("/", 1)[-1].split(";")
    return [(float(lon), float(lat)) for lon, lat in (pair.split(",") for pair in pairs)]


def _route_response(
    locations: list[CoordinatePair], road: list[CoordinatePair], distance: object = 0.0
) -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "code": "Ok",
            "waypoints": [{"location": pair, "distance": distance} for pair in locations],
            "routes": [{"geometry": {"coordinates": road}, "distance": 1300, "duration": 180}],
        },
    )


async def _preview(app: FastAPI, taps: list[CoordinatePair]) -> dict[str, object]:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.post("/api/v1/routes/trace-preview", json={"waypoints": taps})
    assert response.status_code == 200
    preview: dict[str, object] = response.json()
    return preview


def _corridor() -> CorridorRecord:
    return CorridorRecord(
        slug="start-to-end",
        origin_stop=StopZoneRecord(slug="start", centroid=WKTElement("POINT(7 5)", srid=4326)),
        destination_stop=StopZoneRecord(
            slug="end", centroid=WKTElement("POINT(7.01 5)", srid=4326)
        ),
        path_geom=WKTElement("LINESTRING(7 5,7.005 5,7.01 5)", srid=4326),
        h3_cells_res8=[],
        confirmation_count=2,
    )
