"""Standalone Nigeria Places extractor. Does not initialize application settings or the DB."""

from __future__ import annotations

import argparse
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx

from wayfare.infrastructure.overture import RELEASE, PlacePolicy
from wayfare.infrastructure.overture_extract import extract_places
from wayfare.infrastructure.overture_source import download_places


def main(argv: Sequence[str] | None = None) -> int:
    """Filter pinned raw Places data and publish a directory file on success."""
    arguments = _parser().parse_args(argv)
    try:
        policy = PlacePolicy(arguments.min_confidence, arguments.include_apache)
        with TemporaryDirectory() as workspace:
            sources = arguments.input or download_places(arguments.release_root, Path(workspace))
            counts = extract_places(sources, arguments.output, policy)
    except (ValueError, OSError, httpx.HTTPError, subprocess.CalledProcessError) as error:
        print(f"[ERROR] Overture Places {RELEASE}: {error}", file=sys.stderr)
        return 1
    print(
        f"[CONFIRMED] Overture Places {RELEASE}: {counts.written} of {counts.scanned} "
        f"scanned features written to {arguments.output}",
        file=sys.stderr,
    )
    return 0


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m wayfare.overture",
        description=f"Extract Nigerian Overture Places {RELEASE} to UTF-8 JSONL.",
        epilog=(
            "GeoParquet requires ogr2ogr with Parquet and GeoJSONSeq. Default licenses: "
            "CDLA-Permissive-2.0 and CC0-1.0. Include applicable license texts and notices "
            "when redistributing: https://docs.overturemaps.org/attribution/#places"
        ),
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--release-root",
        help="Public Overture HTTPS mirror root through /release (no date); ~43 MB of ranges.",
    )
    source.add_argument(
        "--input",
        type=Path,
        action="append",
        help=f"Local {RELEASE} Places .parquet or GeoJSON sequence; repeat for more files. "
        "The operator must verify local release provenance.",
    )
    parser.add_argument("--output", type=Path, required=True, help="Destination JSONL file")
    parser.add_argument(
        "--min-confidence",
        type=float,
        default=PlacePolicy().min_confidence,
        help="Inclusive threshold in (0, 1] (default: %(default)s); unscored places excluded.",
    )
    parser.add_argument(
        "--include-apache",
        action="store_true",
        help="Include Foursquare; preserve the Apache 2.0 license and Foursquare NOTICE.txt.",
    )
    return parser


if __name__ == "__main__":
    raise SystemExit(main())
