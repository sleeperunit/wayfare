"""Publish one validated source snapshot without touching transit stops or rider reports."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterable, Iterator
from dataclasses import asdict, dataclass
from itertools import islice

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from wayfare.domain.places import Place, normalize_place
from wayfare.infrastructure.place_sources import Source

_BATCH_SIZE = 2000
_FIELDS = (
    "id, name, aliases, kind, latitude, longitude, state, locality, address, source, "
    "attribution, district, search_text, normalized_name"
)
_STAGE = text(f"""
    INSERT INTO incoming ({_FIELDS})
    SELECT {_FIELDS} FROM jsonb_to_recordset(CAST(:batch AS jsonb)) AS rows(
        id text, name text, aliases text[], kind text, latitude float8, longitude float8,
        state text, locality text, address text, source text, attribution text,
        district text, search_text text, normalized_name text
    ) ON CONFLICT (id) DO NOTHING
""")
_PUBLISH = text(f"""
    INSERT INTO directory_places ({_FIELDS}) SELECT {_FIELDS} FROM incoming
    ON CONFLICT (id) DO UPDATE SET
        name = excluded.name, aliases = excluded.aliases, kind = excluded.kind,
        latitude = excluded.latitude, longitude = excluded.longitude, state = excluded.state,
        locality = excluded.locality, district = excluded.district, address = excluded.address,
        attribution = excluded.attribution, normalized_name = excluded.normalized_name,
        search_text = excluded.search_text, updated_at = now()
    WHERE (directory_places.name, directory_places.aliases, directory_places.kind,
        directory_places.latitude, directory_places.longitude, directory_places.state,
        directory_places.locality, directory_places.address, directory_places.attribution,
        directory_places.district, directory_places.search_text, directory_places.normalized_name)
    IS DISTINCT FROM (excluded.name, excluded.aliases, excluded.kind,
        excluded.latitude, excluded.longitude, excluded.state, excluded.locality,
        excluded.address, excluded.attribution, excluded.district, excluded.search_text,
        excluded.normalized_name)
""")
_SCOPE = "source = :source AND (CAST(:state AS text) IS NULL OR state = :state)"


@dataclass(frozen=True, slots=True)
class ImportScope:
    """A partial import never removes rows unless explicitly replacing a source snapshot."""

    source: Source
    state: str | None = None
    replace: bool = False
    minimum: int = 1


@dataclass(frozen=True, slots=True)
class Published:
    """Counts of eligible source IDs, modified records and retirements."""

    places: int
    changed: int
    removed: int


async def import_places(
    engine: AsyncEngine, records: Iterable[Place], scope: ImportScope
) -> Published:
    """Stage in bounded batches, then publish records and cursor version atomically.

    Raises:
        ValueError: An invalid, undersized or unexpectedly shrunken extract was supplied.
    """
    async with engine.begin() as connection:
        await connection.execute(text("SET LOCAL lock_timeout = '5s'"))
        await connection.execute(text("SET LOCAL statement_timeout = '240s'"))
        await connection.execute(
            text(f"""
            CREATE TEMP TABLE incoming ON COMMIT DROP AS
            SELECT {_FIELDS} FROM directory_places WITH NO DATA
        """)
        )
        await connection.execute(text("ALTER TABLE incoming ADD PRIMARY KEY (id)"))
        await _stage_records(connection, iter(records), scope)
        await connection.execute(text("SELECT version FROM directory_version FOR UPDATE"))
        count = int((await connection.execute(text("SELECT count(*) FROM incoming"))).scalar_one())
        if count < max(1, scope.minimum):
            raise ValueError(f"Insufficient place records: {count}")
        await _check_existing_scope(connection, scope)
        removed = await _retire_missing(connection, scope, count) if scope.replace else 0
        changed = (await connection.execute(_PUBLISH)).rowcount
        if changed or removed:
            await _advance_snapshot(connection, scope.source)
        return Published(count, changed, removed)


async def _advance_snapshot(connection: AsyncConnection, source: Source) -> None:
    if source == "overture":
        await connection.execute(
            text("REFRESH MATERIALIZED VIEW CONCURRENTLY directory_pin_checks")
        )
    await connection.execute(text("UPDATE directory_version SET version = version + 1"))


async def _stage_records(
    connection: AsyncConnection, records: Iterator[Place], scope: ImportScope
) -> None:
    while batch := await asyncio.to_thread(_next_batch, records, scope):
        await connection.execute(_STAGE, {"batch": batch})


def _next_batch(records: Iterator[Place], scope: ImportScope) -> str | None:
    rows = []
    for place in islice(records, _BATCH_SIZE):
        if place.source != scope.source or not place.id.startswith(f"{scope.source}:"):
            raise ValueError("Place source does not match the publication scope")
        if scope.state is not None and scope.state != place.state:
            raise ValueError("Place state does not match the publication scope")
        rows.append(index_record(place))
    return json.dumps(rows, ensure_ascii=False, allow_nan=False) if rows else None


def index_record(place: Place) -> dict[str, object]:
    """Make a document using the same folding rules as directory queries."""
    terms = (
        place.name,
        *place.aliases,
        place.locality,
        place.address,
        place.kind,
        place.state,
        place.district,
    )
    return {
        **asdict(place),
        "normalized_name": normalize_place(place.name),
        "search_text": normalize_place(" ".join(terms)),
    }


async def _check_existing_scope(connection: AsyncConnection, scope: ImportScope) -> None:
    # The version lock serializes publishers. Reject the whole snapshot rather than
    # silently counting a foreign ID towards a replacement's minimum size.
    conflict = await connection.scalar(
        text(f"""
            SELECT EXISTS (
                SELECT FROM directory_places WHERE NOT ({_SCOPE})
                AND EXISTS (SELECT FROM incoming WHERE incoming.id = directory_places.id)
            )
        """),
        {"state": scope.state, "source": scope.source},
    )
    if conflict:
        raise ValueError("An existing place belongs to a different publication scope")


async def _retire_missing(connection: AsyncConnection, scope: ImportScope, count: int) -> int:
    params = {"source": scope.source, "state": scope.state}
    previous = await connection.execute(
        text(f"SELECT count(*) FROM directory_places WHERE {_SCOPE}"), params
    )
    if count < previous.scalar_one() * 0.9:
        raise ValueError("Refusing a replacement that shrinks this source by more than 10%")
    deleted = await connection.execute(
        text(f"""
        DELETE FROM directory_places WHERE {_SCOPE}
        AND NOT EXISTS (SELECT FROM incoming WHERE incoming.id = directory_places.id)
    """),
        params,
    )
    return deleted.rowcount
