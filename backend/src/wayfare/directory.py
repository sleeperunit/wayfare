"""Import local snapshots into the Nigerian place directory."""

from __future__ import annotations

import argparse
import asyncio
from collections.abc import Sequence
from pathlib import Path
from typing import get_args

from sqlalchemy.ext.asyncio import create_async_engine

from wayfare.config import load_settings
from wayfare.infrastructure.directory_import import ImportScope, import_places
from wayfare.infrastructure.place_sources import Boundaries, PlaceExtract, Source


def main(argv: Sequence[str] | None = None) -> None:
    """Import licensed source files, optionally restricting publication to one state."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--states", required=True, type=Path, help="Nigeria ADM1 GeoJSON")
    parser.add_argument("--districts", type=Path, help="Nigeria ADM2 GeoJSON")
    parser.add_argument("--source", required=True, choices=get_args(Source))
    parser.add_argument("--input", type=Path, action="append", required=True)
    parser.add_argument("--state", help="Only publish records in this state, e.g. abia")
    parser.add_argument("--minimum", type=int, default=1, help="Minimum distinct eligible places")
    parser.add_argument("--replace", action="store_true", help="Retire missing records in scope")
    args = parser.parse_args(argv)
    if args.replace and args.minimum <= 1:
        parser.error("A replacement requires an explicit --minimum above 1")
    extract = PlaceExtract(
        source=args.source,
        files=tuple(args.input),
        states=Boundaries.load(args.states, "ADM1"),
        districts=Boundaries.load(args.districts, "ADM2") if args.districts else None,
        state=args.state,
    )
    scope = ImportScope(args.source, args.state, args.replace, args.minimum)
    asyncio.run(_publish(extract, scope))


async def _publish(extract: PlaceExtract, scope: ImportScope) -> None:
    # Bulk maintenance has its own bounded database budget, unlike API requests.
    engine = create_async_engine(
        load_settings().database_url.get_secret_value(),
        connect_args={"timeout": 10, "command_timeout": 250},
    )
    try:
        published = await import_places(engine, extract.records(), scope)
        print(f"[CONFIRMED] {scope.source} {scope.state or 'nationwide'}: {published}")
    finally:
        await engine.dispose()


if __name__ == "__main__":
    main()
