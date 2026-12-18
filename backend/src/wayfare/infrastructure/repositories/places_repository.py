"""Bounded PostgreSQL candidate retrieval and versioned state downloads."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy import RowMapping, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import WayfareDomainError
from wayfare.domain.places import (
    DirectoryCursor,
    Place,
    PlaceMatch,
    PlaceSearch,
    StaleDirectoryError,
    rank_places,
)

_PLACE_FIELDS = (
    "id, name, aliases, kind, latitude, longitude, state, locality, address, source, "
    "attribution, district"
)
_PIN_CHECK = "id IN (SELECT id FROM directory_pin_checks) AS needs_pin_check"
_MATCH_FIELDS = f"{_PLACE_FIELDS}, normalized_name, {_PIN_CHECK}"
_OFFLINE_PAGE = text(f"""
    SELECT {_PLACE_FIELDS}, {_PIN_CHECK} FROM directory_places
    WHERE state = :state AND id > :last_id
    ORDER BY id LIMIT :page_size
""")
_READ_SETTINGS = text("""
    SELECT set_config('statement_timeout', '2000ms', true),
           set_config('lock_timeout', '300ms', true),
           set_config('plan_cache_mode', 'force_custom_plan', true),
           set_config('pg_trgm.word_similarity_threshold', '0.42', true)
""")


class DirectoryTimeoutError(WayfareDomainError):
    """The pool, a lock or a query exceeded the directory read budget."""

    error_code = "DIRECTORY_TIMEOUT"
    http_status = 503


async def search_places(session: AsyncSession, search: PlaceSearch) -> list[Place]:
    """Rank a bounded union of name, document, state and nearest-neighbour matches.

    Args:
        session: Request-scoped database session.
        search: Normalized terms, geographic preferences and result cap.

    Returns:
        Distinct suggestions, falling back to trigram spelling matches on a miss.
    """
    parameters: dict[str, object] = {"query": search.query, "prefix": search.query + "%"}
    literal, fuzzy = _match_predicates(search.query, parameters)
    sources = _literal_sources(search, literal, parameters)
    statement = f"""
        WITH literal_matches AS MATERIALIZED ({" UNION ".join(sources)})
        SELECT *, 1.0 AS similarity FROM literal_matches
    """
    if fuzzy:
        statement += f"""
            UNION ALL (
                SELECT {_MATCH_FIELDS}, word_similarity(:query, search_text) AS similarity
                FROM directory_places
                WHERE NOT EXISTS (SELECT FROM literal_matches) AND {fuzzy}
                LIMIT 128
            )
        """
    async with _read_snapshot(session):
        result = await session.execute(text(statement), parameters)
    matches = (
        PlaceMatch(_place(row), row["normalized_name"], float(row["similarity"]))
        for row in result.mappings()
    )
    return rank_places(matches, search)


async def offline_places(
    session: AsyncSession, state: str, limit: int, cursor: DirectoryCursor | None
) -> tuple[list[Place], DirectoryCursor | None]:
    """Page by the indexed (state, id) key without collapsing distinct source records.

    Args:
        session: Request-scoped database session.
        state: Required state code.
        limit: Maximum places in the page.
        cursor: Validated state-bound continuation, if any.

    Returns:
        Source records and a continuation only if another record exists.

    Raises:
        StaleDirectoryError: The importer published a newer snapshot.
    """
    async with _read_snapshot(session):
        version_result = await session.execute(text("SELECT version FROM directory_version"))
        version = int(version_result.scalar_one())
        if cursor is not None and cursor.version != version:
            raise StaleDirectoryError("Directory changed; restart the state download")
        page = await session.execute(
            _OFFLINE_PAGE,
            {"state": state, "last_id": cursor.last_id if cursor else "", "page_size": limit + 1},
        )
    rows = page.mappings().all()
    places = [_place(row) for row in rows[:limit]]
    continuation = DirectoryCursor(version, state, places[-1].id) if len(rows) > limit else None
    return places, continuation


def _match_predicates(query: str, parameters: dict[str, object]) -> tuple[str, str]:
    # Separate LIKE clauses let GIN intersect trigrams regardless of query token order.
    terms = sorted(set(query.split()), key=lambda term: (-len(term), term))
    literal: list[str] = []
    fuzzy: list[str] = []
    for ordinal, term in enumerate(terms):
        parameter = f"term{ordinal}"
        if len(term) >= 3:
            parameters[parameter] = f"%{term}%"
            predicate = f"search_text LIKE :{parameter}"
        elif ordinal == 0:
            # An unanchored two-character pattern has no indexable trigrams.
            parameters.update(first=term + "%", word="% " + term + "%")
            predicate = "(search_text LIKE :first OR search_text LIKE :word)"
        else:
            # Leave index selection to the longer terms and recheck short fragments on hits.
            parameters[parameter] = term
            predicate = f"strpos(search_text, :{parameter}) > 0"
        literal.append(predicate)
        if len(term) >= 4:
            parameters[f"spelling{ordinal}"] = term
            predicate = f"search_text %> :spelling{ordinal}"
        fuzzy.append(predicate)
    return " AND ".join(literal), " AND ".join(fuzzy) if fuzzy != literal else ""


def _literal_sources(
    search: PlaceSearch, predicate: str, parameters: dict[str, object]
) -> list[str]:
    # Keep common kinds/localities from crowding names and local hits out before ranking.
    projection = f"SELECT {_MATCH_FIELDS} FROM directory_places"
    sources = [
        f'({projection} WHERE normalized_name COLLATE "C" LIKE :prefix '
        'ORDER BY normalized_name COLLATE "C" LIMIT 128)',
        f"({projection} WHERE {predicate} LIMIT 128)",
    ]
    if search.state is not None:
        parameters["state"] = search.state
        sources.append(f"({projection} WHERE state = :state AND {predicate} LIMIT 128)")
    if search.origin is not None:
        parameters["longitude"], parameters["latitude"] = search.origin
        # Apply text filtering outside the KNN limit: a rare term must not walk the whole GiST.
        sources.append(f"""(
            SELECT {_MATCH_FIELDS} FROM (
                SELECT {_PLACE_FIELDS}, normalized_name, search_text FROM directory_places
                ORDER BY location <->
                    ST_SetSRID(ST_MakePoint(:longitude, :latitude), 4326)::geography
                LIMIT 256
            ) AS nearest WHERE {predicate}
        )""")
    return sources


@asynccontextmanager
async def _read_snapshot(session: AsyncSession) -> AsyncIterator[None]:
    try:
        async with asyncio.timeout(3.0), session.begin():
            # Version and keyset must see the same import, even across a concurrent commit.
            await session.execute(
                text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            )
            await session.execute(_READ_SETTINGS)
            yield
    except DBAPIError as database_error:
        if getattr(database_error.orig, "sqlstate", None) not in {"57014", "55P03"}:
            raise
        raise DirectoryTimeoutError("Directory read timed out; retry shortly") from database_error
    except (TimeoutError, PoolTimeoutError) as timeout_error:
        raise DirectoryTimeoutError("Directory read timed out; retry shortly") from timeout_error


def _place(row: RowMapping) -> Place:
    return Place(
        id=row["id"],
        name=row["name"],
        aliases=tuple(row["aliases"]),
        kind=row["kind"],
        latitude=row["latitude"],
        longitude=row["longitude"],
        state=row["state"],
        locality=row["locality"],
        address=row["address"],
        source=row["source"],
        attribution=row["attribution"],
        district=row["district"],
        needs_pin_check=row["needs_pin_check"],
    )
