"""Operator moderation of contributed public landmarks; no public approval endpoint."""

from __future__ import annotations

import argparse
import asyncio
import json
from collections.abc import Sequence
from pathlib import Path
from uuid import UUID

from wayfare.config import load_settings
from wayfare.infrastructure.database import build_async_engine, build_session_factory
from wayfare.infrastructure.place_sources import Boundaries
from wayfare.infrastructure.repositories.place_reports import pending_reports, review_report


def main(argv: Sequence[str] | None = None) -> None:
    """Inspect pending pins or apply a single explicit approval or rejection."""
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument("--list", action="store_true")
    actions.add_argument("--approve", type=UUID)
    actions.add_argument("--reject", type=UUID)
    parser.add_argument("--states", type=Path)
    parser.add_argument("--districts", type=Path)
    args = parser.parse_args(argv)
    boundaries = None
    if args.approve:
        if not args.states or not args.districts:
            parser.error("Approval requires --states and --districts")
        boundaries = Boundaries.load(args.states, "ADM1"), Boundaries.load(args.districts, "ADM2")
    asyncio.run(_review(args.approve or args.reject, boundaries))


async def _review(report_id: UUID | None, boundaries: tuple[Boundaries, Boundaries] | None) -> None:
    engine = build_async_engine(load_settings().database_url.get_secret_value())
    try:
        async with build_session_factory(engine).begin() as session:
            if report_id is None:
                print(json.dumps(await pending_reports(session), default=str, indent=2))
                return
            await review_report(session, report_id, approve_with=boundaries)
        print(f"[CONFIRMED] Reviewed {report_id}")
    finally:
        await engine.dispose()


if __name__ == "__main__":
    main()
