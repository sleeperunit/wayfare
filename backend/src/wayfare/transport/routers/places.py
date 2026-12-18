"""Public place suggestions and resumable state directory downloads."""

from __future__ import annotations

import base64
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import WayfareDomainError
from wayfare.domain.places import DirectoryCursor, Place, PlaceSearch, normalize_place
from wayfare.infrastructure.repositories.place_reports import Proposal, submit_report
from wayfare.infrastructure.repositories.places_repository import offline_places, search_places
from wayfare.transport.schemas import ErrorEnvelopeDTO
from wayfare.transport.security import (
    AuthenticatedDevice,
    enforce_rate_limit,
    get_db_session,
    require_idempotency_key,
    verify_anonymous_device,
)

router = APIRouter(
    prefix="/api/v1/places",
    tags=["places"],
    dependencies=[Depends(enforce_rate_limit)],
    responses={
        422: {"model": ErrorEnvelopeDTO},
        429: {"model": ErrorEnvelopeDTO},
        503: {"model": ErrorEnvelopeDTO},
    },
)
_DatabaseSession = Annotated[AsyncSession, Depends(get_db_session)]
_STATE_PATTERN = r"^[a-z]+(-[a-z]+)*$"


class PlaceReportRequest(BaseModel):
    """A public landmark suggestion; explicit street pins only, not a device fix."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)
    name: str = Field(min_length=2, max_length=128)
    alternate_name: str = Field(default="", max_length=128)
    kind: Literal["school", "junction", "market", "estate", "landmark", "area", "bus_stop"]
    latitude: float = Field(strict=True, ge=4, le=14)
    longitude: float = Field(strict=True, ge=2.5, le=15)

    @field_validator("name", "alternate_name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        if value and (not value.isprintable() or len(normalize_place(value)) < 2):
            raise ValueError("Enter a searchable public name")
        return value


class PlaceSearchResponse(BaseModel):
    """Ranked search suggestions."""

    places: list[Place]


class OfflinePlacesResponse(BaseModel):
    """A state snapshot page and its exclusive continuation."""

    places: list[Place]
    next_cursor: str | None


class InvalidPlaceQueryError(WayfareDomainError):
    """Invalid search terms, coordinates or continuation."""

    error_code = "INVALID_PLACE_QUERY"
    http_status = 422


@router.post("/reports", status_code=202, responses={409: {"model": ErrorEnvelopeDTO}})
async def report_place(
    payload: PlaceReportRequest,
    session: _DatabaseSession,
    device: Annotated[AuthenticatedDevice, Depends(verify_anonymous_device)],
    key: Annotated[str, Depends(require_idempotency_key)],
) -> dict[str, UUID]:
    """Queue a signed contribution for operator review, separate from transport service."""
    async with session.begin():
        report_id = await submit_report(
            session, device.device_id, key, Proposal(**payload.model_dump())
        )
    return {"report_id": report_id}


@router.get("/search")
async def search_directory(
    session: _DatabaseSession,
    query: Annotated[str, Query(alias="q", min_length=2, max_length=120)],
    state: Annotated[str | None, Query(pattern=_STATE_PATTERN, max_length=32)] = None,
    latitude: Annotated[float | None, Query(alias="lat", ge=-90, le=90)] = None,
    longitude: Annotated[float | None, Query(alias="lon", ge=-180, le=180)] = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 10,
) -> PlaceSearchResponse:
    """Suggest places nationwide, preferring the requested state and nearby matches.

    Args:
        session: Request-scoped database session.
        query: Up to eight terms. Two-letter searches match word prefixes.
        state: Optional lowercase state code.
        latitude: Latitude in degrees, supplied together with longitude.
        longitude: Longitude in degrees, supplied together with latitude.
        limit: Maximum number of suggestions.

    Returns:
        Ranked suggestions with nearby namesakes collapsed.
    """
    normalized = normalize_place(query)
    terms = normalized.split()
    if len(terms) > 8 or not any(len(term) >= 2 for term in terms):
        raise InvalidPlaceQueryError("Use up to eight terms, at least one of length two or more")
    if (latitude is None) != (longitude is None):
        raise InvalidPlaceQueryError("Supply both lat and lon or neither")
    origin = (longitude, latitude) if longitude is not None and latitude is not None else None
    search = PlaceSearch(query=normalized, state=state, origin=origin, limit=limit)
    return PlaceSearchResponse(places=await search_places(session, search))


@router.get("/offline", responses={409: {"model": ErrorEnvelopeDTO}})
async def download_directory(
    session: _DatabaseSession,
    state: Annotated[str, Query(pattern=_STATE_PATTERN, max_length=32)],
    limit: Annotated[int, Query(ge=1, le=1000)] = 1000,
    after: Annotated[str | None, Query(pattern=r"^[A-Za-z0-9_-]+$", max_length=4096)] = None,
) -> OfflinePlacesResponse:
    """Return one state's records by ID. Restart without a cursor on HTTP 409.

    Args:
        session: Request-scoped database session.
        state: Lowercase state code.
        limit: Maximum number of source records.
        after: Opaque continuation from the same state.

    Returns:
        A page with a null continuation at the end of the snapshot.
    """
    cursor = _decode_cursor(after, state) if after is not None else None
    places, continuation = await offline_places(session, state, limit, cursor)
    next_cursor = _encode_cursor(continuation) if continuation is not None else None
    return OfflinePlacesResponse(places=places, next_cursor=next_cursor)


def _encode_cursor(cursor: DirectoryCursor) -> str:
    payload = f"{cursor.version}:{cursor.state}:{cursor.last_id}".encode()
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_cursor(encoded: str, state: str) -> DirectoryCursor:
    try:
        payload = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode()
        version, scope, last_id = payload.split(":", 2)
        cursor = DirectoryCursor(int(version), scope, last_id)
        if not 0 <= cursor.version < 2**63:
            raise ValueError("Version outside directory counter range")
    except ValueError as parse_error:
        raise InvalidPlaceQueryError("Invalid directory cursor") from parse_error
    if scope != state or not last_id or "\x00" in last_id or _encode_cursor(cursor) != encoded:
        raise InvalidPlaceQueryError("Invalid cursor for this state")
    return cursor
