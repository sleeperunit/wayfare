"""Operational CLI commands for VAPID key generation, pack seeding, and compiling."""

from __future__ import annotations

import argparse
import asyncio
import json
from collections.abc import Sequence
from pathlib import Path

from wayfare.config import load_settings
from wayfare.infrastructure.database import build_async_engine, build_session_factory
from wayfare.infrastructure.pack_compiler import compile_offline_bundle
from wayfare.infrastructure.pack_loader import seed_packs_from_directory
from wayfare.infrastructure.pack_snapper import snap_all_packs_in_directory
from wayfare.infrastructure.repositories.transit_repository import (
    list_city_packs,
    load_pack_graph,
)
from wayfare.infrastructure.web_push_client import generate_vapid_keypair


def main(argv: Sequence[str] | None = None) -> int:
    """Dispatch Wayfare management CLI subcommands."""
    parser = _build_parser()
    parsed_args = parser.parse_args(argv)
    if parsed_args.command == "generate-vapid":
        return _run_generate_vapid()
    if parsed_args.command == "seed-packs":
        return asyncio.run(_run_seed_packs(Path(parsed_args.packs_dir)))
    if parsed_args.command == "compile-packs":
        output_dir = Path(parsed_args.output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)
        return asyncio.run(_run_compile_packs(output_dir))
    if parsed_args.command == "snap-packs":
        return asyncio.run(_run_snap_packs(Path(parsed_args.packs_dir), str(parsed_args.osrm_url)))
    parser.print_help()
    return 1


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wayfare-cli", description="Wayfare operator CLI")
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("generate-vapid", help="Print a fresh VAPID P-256 keypair")
    seed_parser = subparsers.add_parser("seed-packs", help="Validate and seed City Packs")
    seed_parser.add_argument("--packs-dir", default="../packs", help="Path to packs directory")
    compile_parser = subparsers.add_parser(
        "compile-packs", help="Compile City Packs to static JSON bundles"
    )
    compile_parser.add_argument("--output-dir", default="../packs/compiled", help="Output folder")
    snap_parser = subparsers.add_parser(
        "snap-packs", help="Snap City Pack landmarks and corridors to OSM road geometry"
    )
    snap_parser.add_argument("--packs-dir", default="../packs", help="Path to packs directory")
    snap_parser.add_argument(
        "--osrm-url", default="https://router.project-osrm.org", help="OSRM base URL"
    )
    return parser


def _run_generate_vapid() -> int:
    public_key, private_key = generate_vapid_keypair()
    print(f"VAPID_PUBLIC_KEY={public_key}")
    print(f"VAPID_PRIVATE_KEY={private_key}")
    return 0


async def _run_seed_packs(packs_dir: Path) -> int:
    settings = load_settings()
    engine = build_async_engine(settings.database_url.get_secret_value())
    session_factory = build_session_factory(engine)
    try:
        async with session_factory() as session, session.begin():
            seeded = await seed_packs_from_directory(session, packs_dir)
        print(f"[CONFIRMED] Seeded packs: {', '.join(seeded)}")
    finally:
        await engine.dispose()
    return 0


async def _run_compile_packs(output_dir: Path) -> int:
    settings = load_settings()
    engine = build_async_engine(settings.database_url.get_secret_value())
    session_factory = build_session_factory(engine)
    try:
        async with session_factory() as session:
            await _compile_all_packs(session, output_dir)
    finally:
        await engine.dispose()
    return 0


async def _compile_all_packs(session: object, output_dir: Path) -> None:
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(session, AsyncSession)
    for pack in await list_city_packs(session):
        await _compile_single_pack(session, pack.pack_id, output_dir)


async def _compile_single_pack(session: object, pack_id: str, output_dir: Path) -> None:
    from sqlalchemy.ext.asyncio import AsyncSession

    assert isinstance(session, AsyncSession)
    loaded = await load_pack_graph(session, pack_id)
    if loaded is None:
        return
    pack_row, stop_rows, corridor_rows = loaded
    bundle_payload, etag = compile_offline_bundle(pack_row, stop_rows, corridor_rows)
    target_file = output_dir / f"{pack_id}.bundle.json"
    await asyncio.to_thread(target_file.write_text, json.dumps(bundle_payload, indent=2), "utf-8")
    print(f"[CONFIRMED] Compiled {target_file} ETag={etag}")


async def _run_snap_packs(packs_dir: Path, osrm_url: str) -> int:
    updated = await snap_all_packs_in_directory(packs_dir, osrm_base_url=osrm_url)
    print(f"Snapped packs to road network: {', '.join(updated)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
