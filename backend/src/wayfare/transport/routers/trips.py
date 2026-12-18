"""Crowdsourced trip/fare ingestion and multi-criteria A-to-B routing endpoints."""

from __future__ import annotations

import asyncio
from dataclasses import asdict

import structlog
from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import CorridorNotFoundError, InvalidTraceError
from wayfare.domain.geometry_utils import parse_gpx_tracks
from wayfare.domain.models import TracePoint
from wayfare.domain.routing_graph import find_itineraries
from wayfare.infrastructure.repositories.route_trace_repository import (
    TraceEditCommand,
    apply_traced_corridor_geometry,
    list_recent_route_updates,
)
from wayfare.infrastructure.repositories.transit_repository import (
    TripSubmitCommand,
    load_routing_inputs,
    record_trip_submission,
)
from wayfare.infrastructure.road_router import (
    TRACE_SIMPLIFY_DEGREES,
    RoadRouteMiss,
    preview_road_route,
)
from wayfare.transport.schemas import (
    RouteTraceEditRequest,
    RouteTraceEditResponse,
    RouteTracePreviewRequest,
    RouteTracePreviewResponse,
    RouteUpdateNoticeDTO,
    TripSubmissionRequest,
    TripSubmissionResponse,
)
from wayfare.transport.security import (
    AuthenticatedDevice,
    get_db_session,
    require_idempotency_key,
    verify_anonymous_device,
)

_LOGGER = structlog.get_logger(__name__)
# Include multi-stop retries within the PWA's 7.5-second deadline.
_PREVIEW_DEADLINE_SECONDS = 6.5

trips_router = APIRouter(prefix="/api/v1/trips", tags=["trips"])
routes_router = APIRouter(prefix="/api/v1/routes", tags=["routes"])


@trips_router.post("", status_code=status.HTTP_201_CREATED)
async def submit_trip_report(
    payload: TripSubmissionRequest,
    request: Request,
    response: Response,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    idempotency_key: str = Depends(require_idempotency_key),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> TripSubmissionResponse:
    """Ingest a crowdsourced ride & tfare report with optional privacy-trimmed GPS/GPX."""
    command = _build_trip_submit_command(payload, request, auth_device, idempotency_key)
    async with session.begin():
        submission, snapped_trace, matched_slug, is_duplicate = await record_trip_submission(
            session, command
        )
    if is_duplicate:
        response.status_code = status.HTTP_200_OK
    resolved_slug = (
        snapped_trace.matched_corridor_slug
        if snapped_trace and snapped_trace.matched_corridor_slug
        else matched_slug
    )
    return TripSubmissionResponse(
        submission_id=submission.submission_id,
        corridor_id=submission.corridor_id,
        matched_corridor_slug=resolved_slug,
        snapped_ratio=snapped_trace.snapped_ratio if snapped_trace else None,
        is_duplicate=is_duplicate,
        created_at=submission.created_at,
    )


def _build_trip_submit_command(
    payload: TripSubmissionRequest,
    request: Request,
    auth_device: AuthenticatedDevice,
    idempotency_key: str,
) -> TripSubmitCommand:
    settings = request.app.state.settings
    origin_coords = (
        (payload.origin_longitude, payload.origin_latitude)
        if payload.origin_longitude is not None and payload.origin_latitude is not None
        else None
    )
    destination_coords = (
        (payload.destination_longitude, payload.destination_latitude)
        if payload.destination_longitude is not None and payload.destination_latitude is not None
        else None
    )
    return TripSubmitCommand(
        idempotency_key=idempotency_key,
        device_id=auth_device.device_id,
        origin_label=payload.origin_label,
        destination_label=payload.destination_label,
        vehicle_mode=payload.vehicle_mode,
        fare_amount=payload.fare_amount,
        currency_code=payload.currency_code.upper(),
        time_bucket=payload.time_bucket,
        condition=payload.condition,
        boarding_tip=payload.boarding_tip,
        driver_callout=payload.driver_callout,
        origin_coords=origin_coords,
        destination_coords=destination_coords,
        trace_points=_resolve_trace_points(payload),
        road_routing_enabled=bool(settings.road_routing_enabled),
        osrm_base_url=str(settings.osrm_base_url),
    )


@routes_router.get("/search")
async def search_transit_routes(
    origin: str = Query(min_length=2, max_length=128),
    destination: str = Query(min_length=2, max_length=128),
    pack_id: str | None = Query(default=None, max_length=64),
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> dict[str, object]:
    """Compute ranked A-to-B transit itineraries with fare ranges and transfers."""
    stop_nodes, corridor_edges, _ = await load_routing_inputs(session, pack_id=pack_id)
    itineraries = find_itineraries(stop_nodes, corridor_edges, origin, destination)
    return {
        "origin_query": origin,
        "destination_query": destination,
        "itineraries": [asdict(option) for option in itineraries],
    }


@routes_router.post("/trace-preview", response_model_exclude_none=True)
async def preview_traced_route_geometry(
    payload: RouteTracePreviewRequest,
    request: Request,
) -> RouteTracePreviewResponse:
    """Snap an in-progress waypoint draft onto streets without mutating stored corridors."""
    settings = request.app.state.settings
    cleaned_waypoints = [
        (round(float(lon_coord), 6), round(float(lat_coord), 6))
        for lon_coord, lat_coord in payload.waypoints
    ]
    fallback = RouteTracePreviewResponse(coordinates=cleaned_waypoints, snapped_to_roads=False)
    if not payload.snap_to_roads or not settings.road_routing_enabled:
        return fallback
    try:
        async with asyncio.timeout(_PREVIEW_DEADLINE_SECONDS):
            routed = await preview_road_route(
                cleaned_waypoints,
                base_url=str(settings.osrm_base_url),
                # Only multi-stop traces need time reserved for a second request.
                timeout_seconds=_PREVIEW_DEADLINE_SECONDS if len(cleaned_waypoints) == 2 else 3.5,
                simplify_tolerance=TRACE_SIMPLIFY_DEGREES,
                include_road_section=payload.include_road_section,
            )
    except TimeoutError:
        _LOGGER.warning("road_preview_deadline_exceeded")
        return fallback
    if isinstance(routed, RoadRouteMiss):
        return RouteTracePreviewResponse(
            coordinates=cleaned_waypoints,
            snapped_to_roads=False,
            failure_reason=routed.reason,
            unmatched_waypoint=routed.waypoint_index,
            road_section=routed.road_section,
        )
    if routed is None or len(routed.coordinates) < 2:
        return fallback
    return RouteTracePreviewResponse(coordinates=routed.coordinates, snapped_to_roads=True)


@routes_router.post("/trace-edit")
async def edit_traced_route_geometry(
    payload: RouteTraceEditRequest,
    request: Request,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> RouteTraceEditResponse:
    """Save a commuter-traced route line and enqueue update pings to nearby riders."""
    settings = request.app.state.settings
    async with session.begin():
        corridor, resolved_coords, pinged_count = await apply_traced_corridor_geometry(
            session,
            TraceEditCommand(
                editor_device_id=auth_device.device_id,
                corridor_slug=payload.corridor_slug,
                origin_label=payload.origin_label,
                destination_label=payload.destination_label,
                origin_coords=payload.origin_coords,
                destination_coords=payload.destination_coords,
                waypoints=payload.waypoints,
                snap_to_roads=payload.snap_to_roads,
                road_routing_enabled=bool(settings.road_routing_enabled),
                osrm_base_url=str(settings.osrm_base_url),
            ),
        )
    if corridor is None:
        raise CorridorNotFoundError("Could not match stops for traced route line")
    return RouteTraceEditResponse(
        corridor_slug=corridor.slug,
        pack_id=corridor.pack_id,
        origin_slug=corridor.origin_stop.slug,
        destination_slug=corridor.destination_stop.slug,
        coordinates=resolved_coords,
        pinged_commuter_count=pinged_count,
        updated_at=corridor.updated_at,
    )


@routes_router.get("/updates")
async def get_recent_area_route_updates(
    zones: str | None = Query(default=None, max_length=512),
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> list[RouteUpdateNoticeDTO]:
    """Return recent community-traced route updates for the rider's travel areas."""
    zone_list = [slug.strip() for slug in zones.split(",") if slug.strip()] if zones else None
    updated_corridors = await list_recent_route_updates(session, zone_slugs=zone_list)
    return [
        RouteUpdateNoticeDTO(
            corridor_slug=corridor.slug,
            pack_id=corridor.pack_id,
            origin_name=corridor.origin_stop.name,
            destination_name=corridor.destination_stop.name,
            updated_at=corridor.updated_at,
        )
        for corridor in updated_corridors
    ]


def _resolve_trace_points(payload: TripSubmissionRequest) -> list[TracePoint]:
    if payload.gpx_xml:
        tracks = parse_gpx_tracks(payload.gpx_xml)
        if not tracks:
            raise InvalidTraceError("Uploaded GPX document contains no tracks")
        return tracks[0]
    return [
        TracePoint(
            latitude=point.latitude,
            longitude=point.longitude,
            recorded_at=point.recorded_at,
            accuracy_meters=point.accuracy_meters,
            speed_mps=point.speed_mps,
        )
        for point in payload.trace_points
    ]
