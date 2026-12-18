"""Stream Overture GeoJSON sequences or spatially pruned local GeoParquet into JSONL."""

from __future__ import annotations

import json
import subprocess
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import IO, TextIO

from wayfare.infrastructure.overture import NIGERIA, PlacePolicy, normalize_place

_MAX_LINE_BYTES = 1_048_576


@dataclass(frozen=True, slots=True)
class Extraction:
    """Counts after any GDAL spatial pruning, before and after the directory policy."""

    scanned: int
    written: int


def extract_places(sources: Sequence[Path], output: Path, policy: PlacePolicy) -> Extraction:
    """Publish a nonempty UTF-8 directory atomically after every source succeeds.

    Args:
        sources: Local Overture Places GeoParquet or line-delimited GeoJSON files.
        output: JSONL destination on the local filesystem.
        policy: Confidence and license settings for this extraction.

    Raises:
        ValueError: Invalid input, unsafe line size, or no eligible places.
        subprocess.CalledProcessError: GDAL failed to decode a Parquet source.
    """
    if output.resolve() in {source.resolve() for source in sources}:
        raise ValueError("Output must be separate from all Overture inputs")
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as folder:
        pending = Path(folder) / "places.jsonl"
        scanned = written = 0
        with pending.open("w", encoding="utf-8", newline="\n") as destination:
            for source in sources:
                counts = _extract_file(source, destination, policy)
                scanned += counts.scanned
                written += counts.written
        if not written:
            raise ValueError(f"No eligible Overture places in {scanned} scanned features")
        pending.replace(output)
    return Extraction(scanned, written)


def _extract_file(source: Path, destination: TextIO, policy: PlacePolicy) -> Extraction:
    scanned = written = 0
    with _open_sequence(source) as stream:
        for feature in _features(stream, source):
            scanned += 1
            place = normalize_place(feature, policy)
            if place is None:
                continue
            line = json.dumps(place, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            destination.write(line + "\n")
            written += 1
    return Extraction(scanned, written)


@contextmanager
def _open_sequence(source: Path) -> Iterator[IO[bytes]]:
    if not source.is_file():
        raise ValueError(f"Expected a local Overture file: {source}")
    if source.suffix.lower() != ".parquet":
        with source.open("rb") as stream:
            yield stream
        return
    # The covering bbox is essential: the staged files omit nonintersecting row groups.
    command = [
        "ogr2ogr",
        "-if",
        "Parquet",
        "-f",
        "GeoJSONSeq",
        "-lco",
        "COORDINATE_PRECISION=15",
        "-spat",
        *map(str, NIGERIA),
        "/vsistdout/",
        str(source.resolve()),
    ]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        assert process.stdout is not None
        try:
            yield process.stdout
        except BaseException:
            process.kill()
            raise
        if process.wait() != 0:
            raise subprocess.CalledProcessError(process.returncode, command)


def _features(stream: IO[bytes], source: Path) -> Iterator[object]:
    line_number = 0
    while line := stream.readline(_MAX_LINE_BYTES + 1):
        line_number += 1
        if len(line) > _MAX_LINE_BYTES:
            raise ValueError(f"{source}:{line_number}: oversized Overture feature")
        if not line.strip():
            continue
        try:
            feature = json.loads(line.removeprefix(b"\x1e").decode("utf-8"))
        except (ValueError, RecursionError) as error:
            raise ValueError(f"{source}:{line_number}: invalid GeoJSON sequence") from error
        if not isinstance(feature, dict) or feature.get("type") != "Feature":
            raise ValueError(f"{source}:{line_number}: expected one GeoJSON Feature per line")
        yield feature
