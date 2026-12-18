"""Atomic directory publication against the session's migrated PostGIS container."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from dataclasses import asdict, replace
from pathlib import Path

import pytest
from shapely.geometry import box, mapping
from sqlalchemy import RowMapping, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine

from wayfare import directory
from wayfare.domain.places import Place, PlaceSearch
from wayfare.infrastructure.directory_import import ImportScope, Published, import_places
from wayfare.infrastructure.repositories.places_repository import offline_places, search_places
from wayfare.infrastructure.web_push_client import generate_vapid_keypair

type DirectoryDatabase = tuple[AsyncEngine, int]
_MARKET = Place(
    id="community:ingest-0",
    name="Éast Market",
    aliases=("Ọ́zụ́ Square", "East Gate"),
    kind="market",
    latitude=4.75,
    longitude=7.25,
    state="abia",
    locality="Creek Town",
    district="River Ward",
    address="12 Palm Road",
    source="community",
    attribution="Town survey",
)
_SCHOOL = replace(_MARKET, id="community:ingest-1", name="Hill School", aliases=(), kind="school")
_LOCAL = ImportScope("community", state="abia")
_REPLACE = replace(_LOCAL, replace=True, minimum=2)


@pytest.fixture
async def directory_db(postgis_async_url: str) -> AsyncIterator[DirectoryDatabase]:
    """Restore committed imports even if a test fails before checking the directory."""
    engine = create_async_engine(
        postgis_async_url, connect_args={"timeout": 5, "command_timeout": 15}
    )
    async with AsyncExitStack() as cleanup:
        cleanup.push_async_callback(engine.dispose)
        version, rows = await _snapshot(engine)
        assert not rows, "Replacement tests require an empty testcontainer directory"
        cleanup.push_async_callback(_restore_directory, engine, version)
        yield engine, version


@pytest.mark.parametrize("minimum", [[], ["--minimum", "1"], ["--minimum", "0"]])
def test_should_reject_unsafe_cli_replacement_before_opening_inputs(
    tmp_path: Path, minimum: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    arguments = ["--states", str(tmp_path / "states.geojson"), "--source", "community"]
    with pytest.raises(SystemExit) as rejected:
        directory.main(
            [*arguments, "--input", str(tmp_path / "places.jsonl"), "--replace", *minimum]
        )
    assert rejected.value.code == 2
    assert "--minimum above 1" in capsys.readouterr().err


async def test_should_publish_only_located_state_records_from_multiple_cli_inputs(
    directory_db: DirectoryDatabase,
    postgis_async_url: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine, initial_version = directory_db
    public_key, private_key = generate_vapid_keypair()
    monkeypatch.setenv("DATABASE_URL", postgis_async_url)
    monkeypatch.setenv("VAPID_PUBLIC_KEY", public_key)
    monkeypatch.setenv("VAPID_PRIVATE_KEY", private_key)
    first, second = tmp_path / "markets.jsonl", tmp_path / "schools.jsonl"
    elsewhere = replace(_MARKET, id="community:ingest-2", longitude=8.25)
    first.write_text(_survey_record(_MARKET) + _survey_record(elsewhere))
    second.write_text(_survey_record(_SCHOOL))
    arguments = [
        "--states",
        str(_boundaries(tmp_path, "ADM1", "Abia", 37)),
        "--districts",
        str(_boundaries(tmp_path, "ADM2", "River Ward", 774)),
        "--source",
        "community",
        "--state",
        "abia",
        "--input",
        str(first),
        "--input",
        str(second),
        "--replace",
        "--minimum",
        "2",
    ]
    await asyncio.to_thread(directory.main, arguments)

    version, rows = await _snapshot(engine)
    assert (version, len(rows)) == (initial_version + 1, 2)
    async with AsyncSession(engine) as session:
        assert await offline_places(session, "abia", 10, None) == ([_MARKET, _SCHOOL], None)
        search = PlaceSearch("ozu river", state=None, origin=None, limit=5)
        assert await search_places(session, search) == [_MARKET]


async def test_should_publish_duplicate_ids_once_and_leave_replays_untouched(
    directory_db: DirectoryDatabase,
) -> None:
    engine, initial_version = directory_db
    records = [_MARKET, _SCHOOL, _MARKET]
    async with asyncio.TaskGroup() as publications:
        first = publications.create_task(import_places(engine, records, _LOCAL))
        second = publications.create_task(import_places(engine, records, _LOCAL))
    assert {first.result(), second.result()} == {Published(2, 2, 0), Published(2, 0, 0)}
    snapshot = await _snapshot(engine)
    assert snapshot[0] == initial_version + 1
    assert await import_places(engine, records, _REPLACE) == Published(2, 0, 0)
    assert await _snapshot(engine) == snapshot

    renamed = replace(_MARKET, name="Café West", aliases=("New Gate",), district="West Ward")
    assert await import_places(engine, [renamed], _LOCAL) == Published(1, 1, 0)
    version, rows = await _snapshot(engine)
    assert version == initial_version + 2
    market, school = rows
    assert school == snapshot[1][1]
    assert market["normalized_name"] == "cafe west"
    assert (
        market["search_text"] == "cafe west new gate creek town 12 palm road market abia west ward"
    )


@pytest.mark.parametrize(
    ("invalid", "reason"),
    [
        (replace(_SCHOOL, source="osm"), "source"),
        (replace(_SCHOOL, id="osm:ingest-1"), "source"),
        (replace(_SCHOOL, state="fct"), "state"),
    ],
)
async def test_should_reject_mixed_publication_scopes_without_committing_valid_rows(
    directory_db: DirectoryDatabase, invalid: Place, reason: str
) -> None:
    engine, initial_version = directory_db
    with pytest.raises(ValueError, match=f"Place {reason} does not match"):
        await import_places(engine, [_MARKET, invalid], _LOCAL)
    assert await _snapshot(engine) == (initial_version, [])


@pytest.mark.parametrize("scope", [_LOCAL, _REPLACE])
async def test_should_reject_cross_state_id_changes_except_in_nationwide_publications(
    directory_db: DirectoryDatabase, scope: ImportScope
) -> None:
    engine, _ = directory_db
    nationwide = ImportScope("community")
    await import_places(engine, [replace(_MARKET, state="fct"), _SCHOOL], nationwide)
    before = await _snapshot(engine)
    records = [_MARKET, replace(_SCHOOL, id="community:ingest-2")]
    with pytest.raises(ValueError, match="different publication scope"):
        await import_places(engine, records, scope)
    assert await _snapshot(engine) == before
    assert await import_places(engine, [_MARKET], nationwide) == Published(1, 1, 0)


@pytest.mark.parametrize("records", [[], [_MARKET, _MARKET]])
async def test_should_require_enough_distinct_ids_before_retiring_places(
    directory_db: DirectoryDatabase, records: list[Place]
) -> None:
    engine, _ = directory_db
    await import_places(engine, [_MARKET, _SCHOOL], _LOCAL)
    before = await _snapshot(engine)
    with pytest.raises(ValueError, match="Insufficient place records"):
        await import_places(engine, records, _REPLACE)
    assert await _snapshot(engine) == before


async def test_should_roll_back_retirements_when_the_replacement_violates_a_db_constraint(
    directory_db: DirectoryDatabase,
) -> None:
    engine, _ = directory_db
    await import_places(engine, [_MARKET, _SCHOOL], _LOCAL)
    before = await _snapshot(engine)
    # Staging accepts this latitude, but the published table checks it after retiring the school.
    invalid = replace(_SCHOOL, id="community:ingest-2", latitude=91.0)
    with pytest.raises(IntegrityError) as rejected:
        await import_places(engine, [replace(_MARKET, name="Renamed"), invalid], _REPLACE)
    assert getattr(rejected.value.orig, "sqlstate", None) == "23514"
    assert await _snapshot(engine) == before


async def test_should_apply_the_ten_percent_shrink_limit_only_to_the_replaced_scope(
    directory_db: DirectoryDatabase,
) -> None:
    engine, _ = directory_db
    local = [replace(_MARKET, id=f"community:ingest-{number}") for number in range(10)]
    other_state = replace(_MARKET, id="community:ingest-capital", state="fct")
    other_source = replace(_MARKET, id="osm:ingest-0", source="osm")
    await import_places(engine, [*local, other_state], ImportScope("community"))
    await import_places(engine, [other_source], ImportScope("osm"))
    before = await _snapshot(engine)

    with pytest.raises(ValueError, match="more than 10%"):
        await import_places(engine, local[:-2], _REPLACE)
    assert await _snapshot(engine) == before

    assert await import_places(engine, local[:-1], _REPLACE) == Published(9, 0, 1)
    version, rows = await _snapshot(engine)
    assert version == before[0] + 1
    assert rows == [row for row in before[1] if row["id"] != local[-1].id]


async def test_should_flag_only_distant_listings_and_clear_warnings_after_correction(
    directory_db: DirectoryDatabase,
) -> None:
    engine, _ = directory_db
    scope = ImportScope("overture")
    listings = [
        replace(
            _MARKET,
            id=f"overture:ingest-{number}",
            source="overture",
            name=f"Store {number}",
            latitude=5.5 + number / 10000,
            locality="Umuahia",
            district="Central Ward",
        )
        for number in range(20)
    ]
    distant = replace(listings[0], id="overture:ingest-school", name="Hill School", latitude=4.9)
    sparse = replace(distant, id="overture:ingest-sparse", name="Café", locality="Other City")
    await import_places(engine, [*listings, distant, sparse], scope)
    async with AsyncSession(engine) as session:
        page, _ = await offline_places(session, "abia", 30, None)
        assert [place.id for place in page if place.needs_pin_check] == [distant.id]
        query = PlaceSearch("hill school", state="abia", origin=None, limit=5)
        assert await search_places(session, query) == [replace(distant, needs_pin_check=True)]
        corrected = replace(distant, latitude=5.51)
        await import_places(engine, [corrected], scope)
        assert await search_places(session, query) == [corrected]


async def _snapshot(engine: AsyncEngine) -> tuple[int, list[RowMapping]]:
    async with engine.connect() as connection:
        version = await connection.execute(text("SELECT version FROM directory_version"))
        places = await connection.execute(text("SELECT * FROM directory_places ORDER BY id"))
        return int(version.scalar_one()), list(places.mappings())


async def _restore_directory(engine: AsyncEngine, version: int) -> None:
    async with engine.begin() as connection:
        await connection.execute(
            text("DELETE FROM directory_places WHERE id LIKE :pattern"), {"pattern": "%:ingest-%"}
        )
        await connection.execute(text("REFRESH MATERIALIZED VIEW directory_pin_checks"))
        await connection.execute(
            text("UPDATE directory_version SET version = :version"), {"version": version}
        )


def _survey_record(place: Place) -> str:
    fields = asdict(place)
    fields.pop("source")
    fields.pop("district")
    fields.pop("needs_pin_check")
    fields.update(id=place.id.removeprefix("community:"), state="Provider guess")
    return json.dumps(fields) + "\n"


def _boundaries(tmp_path: Path, level: str, name: str, count: int) -> Path:
    features = []
    for ordinal in range(count):
        west, south = 7 + ordinal % 30, 4 + ordinal // 30
        properties = {
            "shapeGroup": "NGA",
            "shapeType": level,
            "shapeName": name if ordinal == 0 else f"Region {ordinal}",
        }
        features.append(
            {
                "type": "Feature",
                "properties": properties,
                "geometry": mapping(box(west, south, west + 1, south + 1)),
            }
        )
    path = tmp_path / f"{level}.geojson"
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}))
    return path
