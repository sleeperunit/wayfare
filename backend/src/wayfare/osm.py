"""Download and verify a HOT Nigeria OpenStreetMap theme from an HDX catalog record."""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import subprocess
import time
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from itertools import batched
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from zipfile import ZipFile

import httpx

_CHUNK_SIZE = 256_000
_MAX_ARCHIVE = 100_000_000
_MAX_UNPACKED = 1_000_000_000


@dataclass(frozen=True, slots=True)
class Archive:
    """Versioned NG GeoJSON archive; If-Match prevents mixing monthly releases."""

    url: str
    etag: str
    size: int

    @classmethod
    def from_catalog(cls, catalog: Path) -> Archive:
        """Identify one licensed HOT Nigeria export from HDX package_show metadata."""
        package = json.loads(catalog.read_bytes())["result"]
        if (
            not package["name"].startswith("hotosm_nga_")
            or "odbl" not in package["license_title"].lower()
        ):
            raise ValueError("Expected a HOT Nigeria ODbL dataset")
        (asset,) = [
            entry for entry in package["resources"] if entry["url"].endswith("_geojson.zip")
        ]
        url = urlsplit(asset["url"])
        if url.scheme != "https" or not url.path.startswith("/ISO3/NGA/"):
            raise ValueError("Expected a Nigerian HTTPS download URL")
        if not 0 < asset["size"] <= _MAX_ARCHIVE or not asset["hash"]:
            raise ValueError("Missing version or oversized archive")
        return cls(asset["url"], asset["hash"], asset["size"])


def main(argv: Sequence[str] | None = None) -> None:
    """Publish a verified GeoJSON sequence for the directory importer."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--cache-dir", type=Path, help="Keep verified ranges for interrupted transfers"
    )
    args = parser.parse_args(argv)
    source = Archive.from_catalog(args.catalog)
    if args.output.resolve() == args.catalog.resolve():
        parser.error("Use a separate output file")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent) as directory:
        archive = Path(directory) / "theme.zip"
        _download(source, archive, args.cache_dir)
        _convert(archive, args.output)
    print(f"[CONFIRMED] {source.etag} written to {args.output}")


def _download(source: Archive, archive: Path, cache_dir: Path | None) -> None:
    offsets = range(0, source.size, _CHUNK_SIZE)
    cache = None
    if cache_dir is not None:
        version = f"{source.url}\n{source.etag}\n{source.size}".encode()
        cache = cache_dir / hashlib.sha256(version).hexdigest()
        cache.mkdir(parents=True, exist_ok=True)
    with (
        httpx.Client(timeout=httpx.Timeout(12, connect=6)) as client,
        archive.open("xb") as stream,
        ThreadPoolExecutor(max_workers=6) as pool,
    ):
        for batch in batched(offsets, 24, strict=False):
            for portion in pool.map(lambda start: _range(client, source, start, cache), batch):
                stream.write(portion)


def _range(client: httpx.Client, source: Archive, start: int, cache: Path | None) -> bytes:
    if cache is None:
        return _fetch(client, source, start)
    length = min(_CHUNK_SIZE, source.size - start)
    checkpoint = cache / f"{start}-{length}"
    digest_length = hashlib.sha256().digest_size
    if checkpoint.is_file() and checkpoint.stat().st_size == digest_length + length:
        saved = checkpoint.read_bytes()
        payload = saved[digest_length:]
        if saved[:digest_length] == hashlib.sha256(payload).digest():
            return payload
    payload = _fetch(client, source, start)
    # Save inside the worker, even when a different range fails earlier in map order.
    with TemporaryDirectory(dir=cache) as directory:
        pending = Path(directory) / "range"
        pending.write_bytes(hashlib.sha256(payload).digest() + payload)
        pending.replace(checkpoint)
    return payload


def _fetch(client: httpx.Client, source: Archive, start: int) -> bytes:
    stop = min(start + _CHUNK_SIZE, source.size)
    headers = {
        "Range": f"bytes={start}-{stop - 1}",
        "If-Match": source.etag,
        "Accept-Encoding": "identity",
    }
    for attempt in range(3):
        try:
            return _part(client, source, headers, start, stop)
        except httpx.TransportError:
            if attempt == 2:
                raise
            time.sleep(random.uniform(0.25, 0.75) * 2**attempt)
    raise RuntimeError("No download attempts configured")


def _part(
    client: httpx.Client, source: Archive, headers: dict[str, str], start: int, stop: int
) -> bytes:
    with client.stream("GET", source.url, headers=headers) as response:
        response.raise_for_status()
        expected = f"bytes {start}-{stop - 1}/{source.size}"
        if response.status_code != 206 or response.headers.get("Content-Range") != expected:
            raise ValueError("Server did not honor the requested range")
        if response.headers.get("ETag") != source.etag:
            raise ValueError("Stale HDX catalog; fetch fresh metadata")
        if response.headers.get("Content-Length") != str(stop - start):
            raise ValueError("Invalid range length")
        if response.headers.get("Content-Encoding", "identity") != "identity":
            raise ValueError("Unexpected encoding for range")
        payload = response.read()
        if len(payload) != stop - start:
            raise ValueError("Incomplete range")
        return payload


def _convert(archive: Path, output: Path) -> None:
    with ZipFile(archive) as bundle:
        (feature_file,) = [
            entry for entry in bundle.infolist() if entry.filename.endswith(".geojson")
        ]
        if not 0 < feature_file.file_size <= _MAX_UNPACKED:
            raise ValueError("Invalid GeoJSON size")
        source = archive.with_suffix(".geojson")
        with bundle.open(feature_file) as content, source.open("xb") as stream:
            while portion := content.read(1_048_576):
                stream.write(portion)
    pending = archive.with_suffix(".geojsonl")
    subprocess.run(
        [
            "ogr2ogr",
            "-f",
            "GeoJSONSeq",
            "-lco",
            "COORDINATE_PRECISION=8",
            str(pending),
            str(source),
        ],
        check=True,
        timeout=300,
    )
    if not pending.stat().st_size:
        raise ValueError("No OpenStreetMap features")
    pending.replace(output)


if __name__ == "__main__":
    main()
