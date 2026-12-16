"""Liveness and live-dependency readiness probes."""

from __future__ import annotations

from datetime import UTC, datetime

import structlog
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.infrastructure.database import check_postgis_readiness
from wayfare.transport.security import get_db_session

LOGGER = structlog.get_logger(__name__)
router = APIRouter(prefix="/health", tags=["health"])


@router.get("/live")
async def liveness_check() -> dict[str, str]:
    """Confirm the ASGI process is responsive."""
    return {"status": "alive"}


@router.get("/ready")
async def readiness_check(
    request: Request,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> JSONResponse:
    """Verify live PostgreSQL/PostGIS connectivity and background worker liveness."""
    try:
        postgis_version = await check_postgis_readiness(session)
    except Exception as probe_error:
        LOGGER.error("readiness_db_probe_failed", error_detail=str(probe_error))
        return JSONResponse(
            status_code=503,
            content={
                "error": {
                    "code": "SERVICE_UNAVAILABLE",
                    "message": "Database readiness probe failed",
                    "timestamp": datetime.now(UTC).isoformat(),
                }
            },
        )
    worker_manager = getattr(request.app.state, "worker_manager", None)
    heartbeat = (
        worker_manager.last_heartbeat_at.isoformat() if worker_manager is not None else "disabled"
    )
    return JSONResponse(
        status_code=200,
        content={
            "status": "ready",
            "postgis_version": postgis_version,
            "worker_heartbeat_at": heartbeat,
        },
    )
