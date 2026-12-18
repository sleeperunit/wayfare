"""Exercise the HOT archive CLI with a memory-backed HTTP transport and local ZIPs."""

from __future__ import annotations

import json
import shutil
from functools import partial
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import httpx
import pytest

from wayfare import osm

_URL = "https://exports.invalid/ISO3/NGA/markets_geojson.zip"
_VERSION = '"survey-2"'


@pytest.mark.parametrize(
    ("name", "license_title", "url", "size", "version"),
    [
        ("hotosm_gha_markets", "ODbL", _URL, 10, _VERSION),
        ("hotosm_nga_markets", "Restricted", _URL, 10, _VERSION),
        ("hotosm_nga_markets", "ODbL", _URL.replace("https:", "http:"), 10, _VERSION),
        ("hotosm_nga_markets", "ODbL", _URL.replace("NGA", "GHA"), 10, _VERSION),
        ("hotosm_nga_markets", "ODbL", _URL, 100_000_001, _VERSION),
        ("hotosm_nga_markets", "ODbL", _URL, 10, ""),
    ],
)
def test_should_reject_ineligible_catalog_entries(
    tmp_path: Path, name: str, license_title: str, url: str, size: int, version: str
) -> None:
    catalog = _catalog(tmp_path, size, name, license_title, url, version)
    with pytest.raises(ValueError):
        osm.Archive.from_catalog(catalog)


@pytest.mark.parametrize(
    ("status", "overrides", "reason"),
    [
        (200, {}, "requested range"),
        (206, {"Content-Range": "bytes 1-3/4"}, "requested range"),
        (206, {"ETag": '"older"'}, "Stale HDX catalog"),
        (206, {"Content-Length": "3"}, "Invalid range length"),
    ],
)
def test_should_keep_previous_extract_when_range_verification_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    status: int,
    overrides: dict[str, str],
    reason: str,
) -> None:
    catalog = _catalog(tmp_path, 4)
    output = tmp_path / "markets.geojsonl"
    output.write_bytes(b"previous snapshot")
    _serve_archive(monkeypatch, b"abcd", status, overrides)

    with pytest.raises(ValueError, match=reason):
        osm.main(["--catalog", str(catalog), "--output", str(output)])
    assert output.read_bytes() == b"previous snapshot"


@pytest.mark.skipif(shutil.which("ogr2ogr") is None, reason="GeoJSONSeq conversion needs GDAL")
def test_should_publish_ordered_ranges_as_a_geojson_sequence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    feature = {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [7.25, 4.75]},
        "properties": {"name": "East Market", "osm_id": "53"},
    }
    collection = json.dumps({"type": "FeatureCollection", "features": [feature]})
    archive = BytesIO()
    with ZipFile(archive, "w") as bundle:
        # The first range must not contain the whole archive.
        bundle.writestr("notes.txt", b" " * 256_000)
        bundle.writestr("markets.geojson", collection)
    payload = archive.getvalue()
    catalog = _catalog(tmp_path, len(payload))
    output = tmp_path / "markets.geojsonl"
    _serve_archive(monkeypatch, payload, 206, {})

    osm.main(["--catalog", str(catalog), "--output", str(output)])
    assert json.loads(output.read_bytes().removeprefix(b"\x1e")) == feature


@pytest.mark.skipif(shutil.which("ogr2ogr") is None, reason="GeoJSONSeq conversion needs GDAL")
def test_should_resume_only_verified_parts_after_a_range_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    feature = {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [7.25, 4.75]},
        "properties": {"name": "School Gate", "osm_id": "72"},
    }
    archive = BytesIO()
    with ZipFile(archive, "w") as bundle:
        bundle.writestr("notes.txt", b" " * 256_000)
        bundle.writestr(
            "markets.geojson", json.dumps({"type": "FeatureCollection", "features": [feature]})
        )
    payload = archive.getvalue()
    catalog = _catalog(tmp_path, len(payload))
    output = tmp_path / "schools.geojsonl"
    arguments = [
        "--catalog",
        str(catalog),
        "--output",
        str(output),
        "--cache-dir",
        str(tmp_path / "cache"),
    ]
    unavailable = {256_000}
    _serve_archive(monkeypatch, payload, 206, {}, unavailable)
    with pytest.raises(httpx.HTTPStatusError):
        osm.main(arguments)
    assert not output.exists()
    unavailable.clear()
    unavailable.add(0)
    osm.main(arguments)
    assert json.loads(output.read_bytes().removeprefix(b"\x1e")) == feature
    for checkpoint in (tmp_path / "cache").glob("*/*"):
        checkpoint.write_bytes(bytes(checkpoint.stat().st_size))
    with pytest.raises(httpx.HTTPStatusError):
        osm.main(arguments)
    assert json.loads(output.read_bytes().removeprefix(b"\x1e")) == feature


def _catalog(
    tmp_path: Path,
    size: int,
    name: str = "hotosm_nga_markets",
    license_title: str = "ODbL",
    url: str = _URL,
    version: str = _VERSION,
) -> Path:
    package = {
        "name": name,
        "license_title": license_title,
        "resources": [
            {"url": _URL.replace("geojson", "shp")},
            {"url": url, "size": size, "hash": version},
        ],
    }
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({"result": package}))
    return catalog


def _serve_archive(
    monkeypatch: pytest.MonkeyPatch,
    payload: bytes,
    status: int,
    overrides: dict[str, str],
    unavailable: set[int] | None = None,
) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == _URL
        assert request.headers["If-Match"] == _VERSION
        assert request.headers["Accept-Encoding"] == "identity"
        start, end = map(int, request.headers["Range"].removeprefix("bytes=").split("-"))
        assert 0 <= start <= end < len(payload)
        if unavailable and start in unavailable:
            return httpx.Response(503)
        headers = {"Content-Range": f"bytes {start}-{end}/{len(payload)}", "ETag": _VERSION}
        return httpx.Response(status, headers=headers | overrides, content=payload[start : end + 1])

    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(
        httpx, "Client", partial(httpx.Client, transport=transport, trust_env=False)
    )
