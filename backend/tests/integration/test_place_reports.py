"""Signed public-landmark proposals and operator decisions on migrated PostGIS."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import FastAPI
from shapely import STRtree
from shapely.geometry import box
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from tests.integration.signing_helper import (
    DeviceSignerIdentity,
    register_test_device,
    signed_request,
)
from wayfare.infrastructure.place_sources import Boundaries
from wayfare.infrastructure.repositories.place_reports import pending_reports, review_report

_REPORTS = "/api/v1/places/reports"
_SEARCH = "/api/v1/places/search"
_OFFLINE = "/api/v1/places/offline"
_PROPOSAL: dict[str, object] = {
    "name": "  Hilltop Learning Centre  ",
    "alternate_name": "Hilltop Gate",
    "kind": "school",
    "latitude": 5.48,
    "longitude": 7.48,
}
_BOUNDARIES = (
    Boundaries(("Abia",), STRtree([box(7, 5, 8, 6)])),
    Boundaries(("Umuahia South",), STRtree([box(7.4, 5.4, 7.5, 5.5)])),
)
_VERSION = text("SELECT version FROM directory_version WHERE singleton")


@dataclass(frozen=True, slots=True)
class ReviewRuntime:
    client: httpx.AsyncClient
    sessions: async_sessionmaker[AsyncSession]
    device: DeviceSignerIdentity
    version: int


@pytest.fixture
async def reviews(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> AsyncIterator[ReviewRuntime]:
    client, app, _ = runtime_bundle
    sessions: async_sessionmaker[AsyncSession] = app.state.session_factory
    device = await register_test_device(client, "https://push.invalid/landmark")
    async with sessions.begin() as session:
        version = (await session.execute(_VERSION)).scalar_one()
    try:
        yield ReviewRuntime(client, sessions, device, version)
    finally:
        async with sessions.begin() as session:
            identity = {"device": UUID(device.device_id)}
            await session.execute(
                text("""
                    DELETE FROM directory_places USING place_reports
                    WHERE directory_places.id = 'community:' || place_reports.report_id::text
                    AND place_reports.device_id = :device
                """),
                identity,
            )
            await session.execute(
                text("DELETE FROM anonymous_devices WHERE device_id = :device"), identity
            )
            await session.execute(
                text("UPDATE directory_version SET version = :version"), {"version": version}
            )


async def test_should_require_a_signed_device_and_request_key(reviews: ReviewRuntime) -> None:
    unsigned = await reviews.client.post(_REPORTS, json=_PROPOSAL)
    missing_key = await _submit(reviews, "")
    assert unsigned.status_code == missing_key.status_code == 401
    async with reviews.sessions.begin() as session:
        assert await pending_reports(session) == []


async def test_should_reject_invalid_public_labels_categories_and_pins(
    reviews: ReviewRuntime,
) -> None:
    for changes in (
        {"name": "---"},
        {"name": "a" * 129},
        {"alternate_name": "West\nGate"},
        {"kind": "house"},
        {"latitude": 3.99},
        {"longitude": 15.01},
        {"longitude": "7.48"},
        {"status": "approved"},
    ):
        response = await _submit(reviews, str(uuid4()), **changes)
        assert response.status_code == 422, changes
    async with reviews.sessions.begin() as session:
        assert await pending_reports(session) == []


async def test_should_queue_one_private_proposal_for_concurrent_retries(
    reviews: ReviewRuntime,
) -> None:
    key = str(uuid4())
    first, second = await asyncio.gather(_submit(reviews, key), _submit(reviews, key))
    assert first.status_code == second.status_code == 202
    assert first.json() == second.json()
    report_id = UUID(first.json()["report_id"])
    conflict = await _submit(reviews, key, latitude=5.49)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "PLACE_REPORT_CONFLICT"
    async with reviews.sessions.begin() as session:
        (pending,) = await pending_reports(session)
        assert pending["report_id"] == report_id
        assert pending["name"] == "Hilltop Learning Centre"
        assert "device_id" not in pending and "idempotency_key" not in pending
    await _assert_unpublished(reviews)


async def test_should_publish_a_reviewed_pin_once_without_adding_transit(
    reviews: ReviewRuntime,
) -> None:
    key = str(uuid4())
    queued = await _submit(reviews, key)
    report_id = UUID(queued.json()["report_id"])
    async with reviews.sessions.begin() as session:
        await review_report(session, report_id, approve_with=_BOUNDARIES)
    retry = await _submit(reviews, key)
    assert retry.json() == queued.json()
    with pytest.raises(ValueError, match="already been reviewed"):
        async with reviews.sessions.begin() as session:
            await review_report(session, report_id, approve_with=None)
    async with reviews.sessions.begin() as session:
        assert await pending_reports(session) == []
        assert await session.scalar(_VERSION) == reviews.version + 1
        assert not await session.scalar(text("SELECT 1 FROM stop_zones WHERE name LIKE 'Hilltop%'"))
    matches = await reviews.client.get(_SEARCH, params={"q": "Hilltop Gate Umuahia"})
    offline = await reviews.client.get(_OFFLINE, params={"state": "abia"})
    assert matches.json()["places"] == offline.json()["places"]
    (place,) = matches.json()["places"]
    assert place == {
        "id": f"community:{report_id}",
        "name": "Hilltop Learning Centre",
        "aliases": ["Hilltop Gate"],
        "kind": "school",
        "latitude": 5.48,
        "longitude": 7.48,
        "state": "abia",
        "district": "Umuahia South",
        "needs_pin_check": False,
        "locality": "",
        "address": "",
        "source": "community",
        "attribution": "Wayfare community",
    }


async def test_should_roll_back_invalid_approval_and_keep_rejection_private(
    reviews: ReviewRuntime,
) -> None:
    queued = await _submit(reviews, str(uuid4()), longitude=9.0)
    report_id = UUID(queued.json()["report_id"])
    with pytest.raises(ValueError, match="outside Nigerian state boundaries"):
        async with reviews.sessions.begin() as session:
            await review_report(session, report_id, approve_with=_BOUNDARIES)
    async with reviews.sessions.begin() as session:
        (pending,) = await pending_reports(session)
        assert pending["report_id"] == report_id
        await review_report(session, report_id, approve_with=None)
        assert await pending_reports(session) == []
    await _assert_unpublished(reviews)


async def _submit(reviews: ReviewRuntime, key: str, **changes: object) -> httpx.Response:
    return await signed_request(
        reviews.client, reviews.device, "POST", _REPORTS, _PROPOSAL | changes, idempotency_key=key
    )


async def _assert_unpublished(reviews: ReviewRuntime) -> None:
    matches = await reviews.client.get(_SEARCH, params={"q": "Hilltop Gate"})
    offline = await reviews.client.get(_OFFLINE, params={"state": "abia"})
    assert matches.json() == {"places": []}
    assert offline.json() == {"places": [], "next_cursor": None}
    async with reviews.sessions.begin() as session:
        assert await session.scalar(_VERSION) == reviews.version
