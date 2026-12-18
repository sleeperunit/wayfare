"""Directory read contracts exercised through FastAPI against migrated PostGIS."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import asdict, replace

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from wayfare.domain.places import Place, normalize_place

type DirectoryRuntime = tuple[httpx.AsyncClient, async_sessionmaker[AsyncSession]]
_SEARCH = "/api/v1/places/search"
_OFFLINE = "/api/v1/places/offline"
_MARKET = Place(
    id="civic:aba:7",
    name="Ariaria International Market",
    aliases=("Ọ́zụ́ Ahịa", "AIM"),
    kind="market",
    latitude=5.122,
    longitude=7.334,
    state="abia",
    locality="Aba",
    address="12 Faulks Road",
    source="civic",
    attribution="Local traders association",
)
_PARK = Place(
    id="osm:1",
    name="Central Park",
    aliases=(),
    kind="park",
    latitude=5.52,
    longitude=7.49,
    state="abia",
    locality="Umuahia",
    address="",
    source="osm",
    attribution="OpenStreetMap contributors",
)
_PLACES = (
    _MARKET,
    _PARK,
    replace(_PARK, id="overture:2", source="overture", name="Céntral-Park", latitude=5.5201),
    replace(_PARK, id="osm:3", name="Central Park Gate", latitude=5.5201),
    replace(_PARK, id="osm:4", latitude=5.125, longitude=7.331, locality="Aba"),
    replace(_PARK, id="osm:5", latitude=9.06, state="fct", locality="Abuja"),
    replace(_PARK, id="osm:6", latitude=5.03, longitude=7.93, state="akwa-ibom", locality="Uyo"),
)
_INSERT = text("""
    INSERT INTO directory_places (
        id, name, aliases, kind, latitude, longitude, state, locality, address, source,
        attribution, search_text, normalized_name
    ) VALUES (
        :id, :name, :aliases, :kind, :latitude, :longitude, :state, :locality, :address, :source,
        :attribution, :search_text, :normalized_name
    )
""")


@pytest.fixture
async def directory_runtime(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> AsyncIterator[DirectoryRuntime]:
    client, app, _ = runtime_bundle
    sessions: async_sessionmaker[AsyncSession] = app.state.session_factory
    async with sessions.begin() as session:
        version = await session.scalar(
            text("SELECT version FROM directory_version WHERE singleton")
        )
        assert version == 0
        await session.execute(_INSERT, [_record(place) for place in _PLACES])
    try:
        yield client, sessions
    finally:
        async with sessions.begin() as session:
            await session.execute(
                text("DELETE FROM directory_places WHERE id = ANY(:ids)"),
                {"ids": [place.id for place in _PLACES]},
            )
            await session.execute(text("UPDATE directory_version SET version = 0"))


async def test_should_return_only_public_fields_when_matching_directory_terms(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, _ = directory_runtime
    expected = {**asdict(_MARKET), "aliases": list(_MARKET.aliases)}
    for query in (
        "riari",
        "  OZU--ahịa ",
        "Aba Ariaria",
        "Faulks 12 market",
        "AI",
        "ariarria",
        "Aba ariarria",
    ):
        response = await client.get(_SEARCH, params={"q": query})
        assert response.status_code == 200, response.text
        assert response.json() == {"places": [expected]}, query
    missing = await client.get(_SEARCH, params={"q": "zzzqqx"})
    assert missing.json() == {"places": []}


async def test_should_bias_without_filtering_and_only_merge_nearby_namesakes(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, _ = directory_runtime
    preferred = await client.get(_SEARCH, params={"q": "central park", "state": "akwa-ibom"})
    nearby = await client.get(
        _SEARCH, params={"q": "central park", "lat": "5.125", "lon": "7.331", "limit": "1"}
    )
    assert preferred.status_code == nearby.status_code == 200
    identifiers = [place["id"] for place in preferred.json()["places"]]
    assert identifiers[0] == "osm:6"
    assert set(identifiers) == {"osm:1", "osm:3", "osm:4", "osm:5", "osm:6"}
    assert [place["id"] for place in nearby.json()["places"]] == ["osm:4"]


async def test_should_find_preferred_places_when_national_candidates_are_saturated(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, sessions = directory_runtime
    common = replace(_PARK, name="Airport Junction", state="lagos", locality="Ikeja")
    places = [replace(common, id=f"bulk:{number}") for number in range(300)]
    places.extend(
        [
            replace(common, id="bulk:state", name="Airport Zuba", state="fct", latitude=9.1),
            replace(common, id="bulk:near", name="Airport Uyo", state="akwa-ibom", latitude=5.03),
        ]
    )
    async with sessions.begin() as session:
        await session.execute(_INSERT, [_record(place) for place in places])
    try:
        preferred = await client.get(_SEARCH, params={"q": "airport", "state": "fct"})
        nearest = await client.get(_SEARCH, params={"q": "airport", "lat": "5.03", "lon": "7.49"})
        assert preferred.json()["places"][0]["id"] == "bulk:state"
        assert nearest.json()["places"][0]["id"] == "bulk:near"
    finally:
        async with sessions.begin() as session:
            await session.execute(text("DELETE FROM directory_places WHERE id LIKE 'bulk:%'"))


async def test_should_page_all_and_only_state_records_when_limit_changes(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, _ = directory_runtime
    first = await client.get(_OFFLINE, params={"state": "abia", "limit": "1"})
    cursor = first.json()["next_cursor"]
    assert first.status_code == 200 and cursor
    assert first.json()["places"] == [{**asdict(_MARKET), "aliases": list(_MARKET.aliases)}]
    second = await client.get(_OFFLINE, params={"state": "abia", "after": cursor, "limit": "4"})
    assert second.status_code == 200
    assert second.json()["next_cursor"] is None
    assert [place["id"] for place in second.json()["places"]] == [
        "osm:1",
        "osm:3",
        "osm:4",
        "overture:2",
    ]
    other = await client.get(_OFFLINE, params={"state": "fct", "after": cursor})
    assert other.status_code == 422
    empty = await client.get(_OFFLINE, params={"state": "ogun"})
    assert empty.json() == {"places": [], "next_cursor": None}


async def test_should_reject_stale_cursor_even_when_import_removes_remaining_records(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, sessions = directory_runtime
    first = await client.get(_OFFLINE, params={"state": "abia", "limit": "2"})
    cursor = first.json()["next_cursor"]
    async with sessions.begin() as session:
        await session.execute(
            text("DELETE FROM directory_places WHERE state = 'abia' AND id = ANY(:ids)"),
            {"ids": [place.id for place in _PLACES]},
        )
        await session.execute(text("UPDATE directory_version SET version = version + 1"))
    stale = await client.get(_OFFLINE, params={"state": "abia", "after": cursor})
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "STALE_DIRECTORY_CURSOR"
    restarted = await client.get(_OFFLINE, params={"state": "abia"})
    assert restarted.json() == {"places": [], "next_cursor": None}


async def test_should_reject_invalid_or_excessive_parameters_before_querying(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, _ = directory_runtime
    for parameters in (
        {},
        {"q": "x"},
        {"q": "%_ "},
        {"q": "az " * 9},
        {"q": "z" * 121},
        {"q": "Aba", "lat": "5"},
        {"q": "Aba", "lon": "7"},
        {"q": "Aba", "lat": "91", "lon": "7"},
        {"q": "Aba", "lat": "5", "lon": "nan"},
        {"q": "Aba", "limit": "0"},
        {"q": "Aba", "limit": "51"},
    ):
        response = await client.get(_SEARCH, params=parameters)
        assert response.status_code == 422, parameters
    for parameters in (
        {},
        {"state": "Akwa Ibom"},
        {"state": "abia", "limit": "1001"},
        {"state": "abia", "after": "invalid"},
        {"state": "abia", "after": "A" * 4097},
    ):
        response = await client.get(_OFFLINE, params=parameters)
        assert response.status_code == 422, parameters


async def test_should_redact_lock_timeout_and_recover_when_database_is_available(
    directory_runtime: DirectoryRuntime,
) -> None:
    client, sessions = directory_runtime
    async with sessions.begin() as session:
        await session.execute(text("LOCK TABLE directory_places IN ACCESS EXCLUSIVE MODE"))
        blocked = await client.get(_SEARCH, params={"q": "aba"})
    assert blocked.status_code == 503
    assert blocked.json()["error"]["code"] == "DIRECTORY_TIMEOUT"
    assert "directory_places" not in blocked.text
    fresh = await client.get(_SEARCH, params={"q": "aba"})
    assert fresh.status_code == 200


def _record(place: Place) -> dict[str, object]:
    fields = (place.name, *place.aliases, place.locality, place.address, place.kind, place.state)
    return {
        **asdict(place),
        "search_text": normalize_place(" ".join(fields)),
        "normalized_name": normalize_place(place.name),
    }
