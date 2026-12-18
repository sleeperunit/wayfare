"""City Pack discovery, ETag offline bundle download, and ODbL open-data exports."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import PackNotFoundError
from wayfare.infrastructure.pack_compiler import (
    compile_offline_bundle,
    export_geojson_feature_collection,
    export_gtfs_frequency_zip,
)
from wayfare.infrastructure.pack_metadata import public_pack_metadata
from wayfare.infrastructure.repositories.transit_repository import (
    list_city_packs,
    load_pack_graph,
)
from wayfare.transport.security import get_db_session

router = APIRouter(prefix="/api/v1/packs", tags=["packs"])


@router.get("")
async def list_available_packs(
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> list[dict[str, object]]:
    """List available City Packs with currency, timezone, and version metadata."""
    pack_rows = await list_city_packs(session)
    return [
        {
            "pack_id": pack.pack_id,
            "version": pack.version,
            "display_name": pack.display_name,
            "currency_code": pack.currency_code,
            "currency_symbol": pack.currency_symbol,
            "timezone": pack.timezone,
            "metadata": public_pack_metadata(pack.metadata_json),
        }
        for pack in pack_rows
    ]


@router.get("/{pack_id}/bundle")
async def get_offline_pack_bundle(
    pack_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> Response:
    """Download a versioned offline routing & fare bundle supporting ETag caching."""
    loaded = await load_pack_graph(session, pack_id)
    if loaded is None:
        raise PackNotFoundError(f"City Pack {pack_id} does not exist")
    pack_record, stop_records, corridor_records = loaded
    bundle_payload, etag_value = compile_offline_bundle(pack_record, stop_records, corridor_records)
    if request.headers.get("If-None-Match") == etag_value:
        return Response(status_code=304, headers={"ETag": etag_value})
    return JSONResponse(
        content=bundle_payload,
        headers={
            "ETag": etag_value,
            "Cache-Control": "public, max-age=300",
            "X-Data-License": "ODbL-1.0",
        },
    )


@router.get("/{pack_id}/export.geojson")
async def export_pack_geojson(
    pack_id: str,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> JSONResponse:
    """Export stops and directional corridors as GeoJSON under ODbL-1.0."""
    loaded = await load_pack_graph(session, pack_id)
    if loaded is None:
        raise PackNotFoundError(f"City Pack {pack_id} does not exist")
    pack_record, stop_records, corridor_records = loaded
    geojson_payload = export_geojson_feature_collection(pack_record, stop_records, corridor_records)
    return JSONResponse(
        content=geojson_payload,
        headers={"X-Data-License": "ODbL-1.0"},
    )


@router.get("/{pack_id}/export.gtfs.zip")
async def export_pack_gtfs(
    pack_id: str,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> Response:
    """Export city corridors and fare rules as a frequency-based GTFS archive."""
    loaded = await load_pack_graph(session, pack_id)
    if loaded is None:
        raise PackNotFoundError(f"City Pack {pack_id} does not exist")
    pack_record, stop_records, corridor_records = loaded
    zip_bytes = export_gtfs_frequency_zip(pack_record, stop_records, corridor_records)
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{pack_id}.gtfs.zip"',
            "X-Data-License": "ODbL-1.0",
        },
    )
