"""Display-only road sections must never move landmarks or change saved traces."""

from functools import partial
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from wayfare.domain.models import CoordinatePair
from wayfare.infrastructure import road_router
from wayfare.transport.routers import trips

_START = (6.972364, 5.412527)
_ROAD_START = (6.973195, 5.414207)
_END = (3.565154, 6.469806)
_ROAD_END = (3.566154, 6.469806)


@pytest.mark.parametrize(
    ("first", "last", "unmatched"),
    [(_ROAD_START, _END, 0), (_START, _ROAD_END, 1), (_ROAD_START, _ROAD_END, None)],
)
async def test_should_return_only_the_road_section_when_access_is_unverified(
    monkeypatch: pytest.MonkeyPatch,
    first: CoordinatePair,
    last: CoordinatePair,
    unmatched: int | None,
) -> None:
    pins = [_START, _END]
    section = [first, (5.123, 6.34), last]
    requests: list[httpx.Request] = []

    def route(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return _response(section)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as provider:
        response = await _preview(monkeypatch, provider, pins)
        assert response["snapped_to_roads"] is False
        assert response["coordinates"] == [list(point) for point in pins]
        assert response["failure_reason"] == "no_segment"
        assert response.get("unmatched_waypoint") == unmatched
        assert response["road_section"] == [list(point) for point in section]
        assert await road_router.fetch_road_route_geometry(pins, client=provider) is None

    preview, strict = requests
    assert preview.url.params["radiuses"] == "250;250"
    assert strict.url.params["radiuses"] == "25;25"


@pytest.mark.parametrize(
    ("pins", "section"),
    [
        ([_START, _END], [(6.976, 5.412527), _END]),
        ([_START, _END], [_END, _ROAD_START]),
        ([_START, (6.982364, 5.412527)], [_ROAD_START, (6.982364, 5.412527)]),
        ([_START, (5.123, 6.34), _END], [_ROAD_START, (5.123, 6.34), _END]),
    ],
)
async def test_should_reject_remote_or_reversed_sections_and_keep_trace_waypoints_strict(
    monkeypatch: pytest.MonkeyPatch, pins: list[CoordinatePair], section: list[CoordinatePair]
) -> None:
    def route(request: httpx.Request) -> httpx.Response:
        if len(pins) > 2:
            assert request.url.params["radiuses"] == "25;25;25"
        return _response(section)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as provider:
        response = await _preview(monkeypatch, provider, pins)
    assert response == {"coordinates": [list(point) for point in pins], "snapped_to_roads": False}


async def test_should_still_use_normal_geometry_when_both_pins_match() -> None:
    pins = [_START, _END]
    road = [_START, (5.123, 6.34), _END]
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda request: _response(road))
    ) as provider:
        result = await road_router.preview_road_route(
            pins,
            base_url="https://osrm.example.test",
            timeout_seconds=3.5,
            simplify_tolerance=road_router.TRACE_SIMPLIFY_DEGREES,
            include_road_section=True,
            client=provider,
        )
    assert isinstance(result, road_router.RoadRouteResult)
    assert result.coordinates == road


async def _preview(
    monkeypatch: pytest.MonkeyPatch, provider: httpx.AsyncClient, pins: list[CoordinatePair]
) -> dict[str, object]:
    app = FastAPI()
    app.state.settings = SimpleNamespace(
        road_routing_enabled=True, osrm_base_url="https://osrm.example.test"
    )
    app.include_router(trips.routes_router)
    preview = partial(road_router.preview_road_route, client=provider)
    monkeypatch.setattr(trips, "preview_road_route", preview)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.post(
            "/api/v1/routes/trace-preview", json={"waypoints": pins, "include_road_section": True}
        )
    assert response.status_code == 200
    body: dict[str, object] = response.json()
    return body


def _response(section: list[CoordinatePair]) -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "code": "Ok",
            "waypoints": [{"location": point} for point in (section[0], section[-1])],
            "routes": [
                {"geometry": {"coordinates": section}, "distance": 525606, "duration": 30000}
            ],
        },
    )
