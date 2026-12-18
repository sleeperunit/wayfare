"""Signed trace edits against isolated PostGIS with an offline road provider."""

from functools import partial

import h3
import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import func, select

from tests.integration.conftest import register_device_with_presence
from tests.integration.signing_helper import register_test_device, signed_request
from wayfare.infrastructure import road_router
from wayfare.infrastructure.orm_models import PushOutboxRecord
from wayfare.infrastructure.repositories import route_trace_repository

type RuntimeBundle = tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]]

_EDIT_PATH = "/api/v1/routes/trace-edit"
_BUNDLE_PATH = "/api/v1/packs/ng-nationwide/bundle"
_START = (7.0, 5.0)
_END = (7.02, 5.0)
_ENDPOINTS = {
    "origin_label": "Trace Market",
    "destination_label": "Trace Station",
    "origin_coords": _START,
    "destination_coords": _END,
}


@pytest.mark.parametrize(
    "failure", ["disabled", "NoSegment", "NoRoute", "timeout", "reversed", "collapsed"]
)
async def test_should_roll_back_new_stops_and_corridor_when_snapping_fails(
    runtime_bundle: RuntimeBundle, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    client, app, _ = runtime_bundle
    editor = await register_test_device(client, "https://push.example.test/trace-rejection")
    await register_device_with_presence(
        client, f"https://push.example.test/watcher-{failure}", [h3.latlng_to_cell(5.0, 7.0, 8)], []
    )
    monkeypatch.setattr(app.state.settings, "road_routing_enabled", failure != "disabled")
    edit = {
        "origin_label": f"Rejected {failure} Market",
        "destination_label": f"Rejected {failure} Station",
        "origin_coords": _START,
        "destination_coords": (7.0001, 5.0) if failure == "collapsed" else _END,
        "snap_to_roads": True,
    }
    before = await client.get(_BUNDLE_PATH)
    pending = await _outbox_size(app)

    def reject(request: httpx.Request) -> httpx.Response:
        assert failure != "disabled"
        assert request.url.params["radiuses"] == "25;25"
        if failure == "timeout":
            raise httpx.ReadTimeout("private provider detail")
        if failure == "reversed":
            return _road_response([_START, _END], [_END, _START])
        if failure == "collapsed":
            return _road_response([_START, _START], [_START, _START])
        return httpx.Response(400, json={"code": failure, "message": "private provider detail"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(reject)) as provider:
        _use_provider(monkeypatch, provider)
        response = await signed_request(client, editor, "POST", _EDIT_PATH, edit)

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "INVALID_TRACE"
    assert "private provider detail" not in response.text
    after = await client.get(_BUNDLE_PATH)
    assert before.headers["etag"] == after.headers["etag"]
    assert await _outbox_size(app) == pending


async def test_should_keep_a_saved_road_when_a_later_edit_cannot_snap(
    runtime_bundle: RuntimeBundle, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, app, _ = runtime_bundle
    editor = await register_test_device(client, "https://push.example.test/trace-preservation")
    monkeypatch.setattr(app.state.settings, "road_routing_enabled", True)
    interior = _waypoints(58)
    pins = [_START, *interior, _END]
    road = [_START, (7.00005, 5.0004), *interior, _END]

    def route(request: httpx.Request) -> httpx.Response:
        if request.url.params["radiuses"] == "25;25":
            return httpx.Response(400, json={"code": "NoRoute"})
        assert request.url.params["radiuses"].split(";") == ["25"] * 60
        return _road_response(pins, road)

    async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as provider:
        _use_provider(monkeypatch, provider)
        edit = {**_ENDPOINTS, "waypoints": interior, "snap_to_roads": True}
        saved = await signed_request(client, editor, "POST", _EDIT_PATH, edit)
        assert saved.status_code == 200
        assert saved.json()["coordinates"] == [list(point) for point in road]
        before = await client.get(_BUNDLE_PATH)
        retry = await signed_request(client, editor, "POST", _EDIT_PATH, {**edit, "waypoints": []})

    assert retry.status_code == 422
    assert retry.json()["error"]["code"] == "INVALID_TRACE"
    after = await client.get(_BUNDLE_PATH)
    assert before.headers["etag"] == after.headers["etag"]
    corridor = next(
        route_line
        for route_line in after.json()["corridors"]
        if route_line["slug"] == saved.json()["corridor_slug"]
    )
    assert corridor["coordinates"] == saved.json()["coordinates"]


async def test_should_count_endpoints_for_snapping_but_keep_120_manual_waypoints(
    runtime_bundle: RuntimeBundle,
) -> None:
    client, _, _ = runtime_bundle
    editor = await register_test_device(client, "https://push.example.test/trace-bounds")
    preview_path = "/api/v1/routes/trace-preview"
    preview = await client.post(preview_path, json={"waypoints": _waypoints(60)})
    assert preview.status_code == 200
    oversized = await client.post(preview_path, json={"waypoints": _waypoints(61)})
    assert oversized.status_code == 422
    for should_snap, count in [(True, 59), (False, 121)]:
        edit = {**_ENDPOINTS, "snap_to_roads": should_snap, "waypoints": _waypoints(count)}
        response = await signed_request(client, editor, "POST", _EDIT_PATH, edit)
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "VALIDATION_ERROR"

    manual = {**_ENDPOINTS, "snap_to_roads": False, "waypoints": _waypoints(120)}
    saved = await signed_request(client, editor, "POST", _EDIT_PATH, manual)
    assert saved.status_code == 200
    assert saved.json()["coordinates"] == [
        list(point) for point in [_START, *_waypoints(120), _END]
    ]


def _waypoints(count: int) -> list[tuple[float, float]]:
    return [(round(7.0 + index / 10_000, 6), 5.0) for index in range(1, count + 1)]


def _use_provider(monkeypatch: pytest.MonkeyPatch, provider: httpx.AsyncClient) -> None:
    fetch = partial(road_router.fetch_road_route_geometry, client=provider)
    monkeypatch.setattr(route_trace_repository, "fetch_road_route_geometry", fetch)


def _road_response(
    pins: list[tuple[float, float]], road: list[tuple[float, float]]
) -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "code": "Ok",
            "waypoints": [{"location": point} for point in pins],
            "routes": [{"geometry": {"coordinates": road}, "distance": 2300, "duration": 300}],
        },
    )


async def _outbox_size(app: FastAPI) -> int:
    async with app.state.session_factory() as session:
        return int(await session.scalar(select(func.count()).select_from(PushOutboxRecord)))
