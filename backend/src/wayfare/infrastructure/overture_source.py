"""Bounded byte-range access to the two pinned GeoParquet shards covering Nigeria."""

from __future__ import annotations

import hashlib
import random
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO
from urllib.parse import urlsplit

import httpx

from wayfare.infrastructure.overture import RELEASE

_CHUNK = 1_000_000
_ATTEMPTS = 3
_MAX_BYTES = 150_000_000


@dataclass(frozen=True, slots=True)
class _Shard:
    filename: str
    size: int
    footer: int
    footer_sha256: str
    intervals: tuple[tuple[int, int], ...]


# Snapshot of https://stac.overturemaps.org/2026-12-16.0/places/place/collection.json.
# Of 16 STAC items, only 00005 and 00008 intersect NIGERIA. For a new pin, intersect
# parquet-reader --json --columns=49,50,51,52 bbox statistics with the guard, then
# use RowGroup.file_offset from parquet-dump-footer --no-scrub --debug. Compressed
# sizes omit interleaved metadata. Ends are exclusive; never reuse across releases.
_SHARDS = (
    _Shard(
        "part-00005-e973ebe2-316f-57d7-92d6-f2a3a03d5af4-c000.zstd.parquet",
        801_746_762,
        798_555_226,
        "f8b987a1aead60555fccf07b8a472ef155f4a11e684807c5a7b3ec7a5f5cdc28",
        ((537_734_939, 545_774_944), (551_473_631, 558_501_221)),  # groups 339-343, 348-351
    ),
    _Shard(
        "part-00008-1989284b-53df-59af-bc74-a6eb9acd4043-c000.zstd.parquet",
        795_532_135,
        792_321_664,
        "2df8a4c311ed8eec1fdd846b105595d676b33f371c8ddb076fae3c36adb800d0",
        ((4, 16_766_520), (25_653_386, 29_060_117), (34_727_629, 36_195_931)),  # 0-9, 16-17, 22
    ),
)


def download_places(release_root: str, workspace: Path) -> list[Path]:
    """Stage sparse files only for GDAL's Nigeria spatial filter in a fresh workspace.

    Args:
        release_root: HTTPS mirror URL ending in /release, without the version.
        workspace: Private scratch directory, to be discarded after extraction.

    Raises:
        ValueError: Invalid source, changed release, or unsafe transfer plan.
        httpx.HTTPError: Failed transfer after bounded retries.
    """
    root = release_root.rstrip("/")
    parsed = urlsplit(root)
    if parsed.scheme != "https" or not parsed.netloc or parsed.path != "/release":
        raise ValueError("Expected an HTTPS Overture mirror root ending in /release")
    if parsed.username or parsed.query or parsed.fragment:
        raise ValueError("Do not include credentials, query or fragment in the mirror URL")
    planned = sum(stop - start for shard in _SHARDS for start, stop in _ranges(shard))
    if planned * _ATTEMPTS > _MAX_BYTES:
        raise ValueError("Overture transfer plan exceeds the network budget")
    prefix = f"{root}/{RELEASE}/theme=places/type=place"
    with httpx.Client(timeout=httpx.Timeout(30, connect=10)) as client:
        return [_stage(client, prefix, shard, workspace) for shard in _SHARDS]


def _ranges(shard: _Shard) -> tuple[tuple[int, int], ...]:
    return ((shard.footer, shard.size), *shard.intervals)


def _stage(client: httpx.Client, prefix: str, shard: _Shard, workspace: Path) -> Path:
    target = workspace / shard.filename
    url = f"{prefix}/{shard.filename}"
    with target.open("xb") as stream:
        stream.write(b"PAR1")
        stream.truncate(shard.size)
    with ThreadPoolExecutor(max_workers=4) as pool:
        for start, stop in _ranges(shard):
            futures = [
                pool.submit(
                    _fetch, client, url, shard.size, target, offset, min(offset + _CHUNK, stop)
                )
                for offset in range(start, stop, _CHUNK)
            ]
            for future in futures:
                future.result()
            if start == shard.footer:
                _verify_footer(target, shard)
    return target


def _verify_footer(target: Path, shard: _Shard) -> None:
    with target.open("rb") as stream:
        stream.seek(shard.footer)
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != shard.footer_sha256:
        raise ValueError(f"Unexpected Parquet footer for {shard.filename}; check the pin")


def _fetch(client: httpx.Client, url: str, size: int, target: Path, start: int, stop: int) -> None:
    with target.open("r+b") as stream:
        stream.seek(start)
        for attempt in range(_ATTEMPTS):
            try:
                _transfer(client, url, size, stream, stop)
                return
            except httpx.TransportError:
                if attempt + 1 == _ATTEMPTS or stream.tell() >= stop:
                    raise
                time.sleep(random.uniform(0.5, 1.5) * 2**attempt)


def _transfer(client: httpx.Client, url: str, size: int, stream: BinaryIO, stop: int) -> None:
    start = stream.tell()
    headers = {"Range": f"bytes={start}-{stop - 1}", "Accept-Encoding": "identity"}
    with client.stream("GET", url, headers=headers) as response:
        response.raise_for_status()
        expected = f"bytes {start}-{stop - 1}/{size}"
        if response.status_code != 206 or response.headers.get("Content-Range") != expected:
            raise ValueError(f"Mirror did not honor range {expected}")
        if response.headers.get("Content-Length") != str(stop - start):
            raise ValueError(f"Incorrect response length for {expected}")
        for chunk in response.iter_raw():
            if stream.tell() + len(chunk) > stop:
                raise ValueError(f"Oversized response for {expected}")
            stream.write(chunk)
    if stream.tell() != stop:
        raise ValueError(f"Incomplete response for {expected}")
