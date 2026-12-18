"""Repository for City Packs, corridors, routing graph loading, and trip submissions."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

import h3
from geoalchemy2.elements import WKTElement
from geoalchemy2.shape import to_shape
from shapely.geometry import LineString
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from wayfare.domain.corridor_dedup import match_or_merge_corridor
from wayfare.domain.fare_analyzer import analyze_fare_observations
from wayfare.domain.map_matching import CorridorGeometry, LocalCorridorMatcher
from wayfare.domain.models import (
    CoordinatePair,
    CorridorEdge,
    CorridorMatchCandidate,
    FareObservation,
    FareSummary,
    SnappedTrace,
    StopZoneNode,
    TimeBucket,
    TracePoint,
    TripCondition,
    VehicleMode,
)
from wayfare.domain.privacy_trimmer import sanitize_and_trim_trace
from wayfare.infrastructure.orm_models import (
    CityPackRecord,
    CorridorRecord,
    StopZoneRecord,
    TripSubmissionRecord,
)
from wayfare.infrastructure.pack_metadata import declared_stop_slugs
from wayfare.infrastructure.repositories.corridor_matching import (
    match_or_create_corridor_by_labels,
    select_corridors_by_labels,
)
from wayfare.infrastructure.repositories.custom_stop_repository import to_stop_node
from wayfare.infrastructure.road_router import snap_trace_to_roads


async def list_city_packs(session: AsyncSession) -> list[CityPackRecord]:
    """List all registered City Packs sorted by pack_id."""
    query = select(CityPackRecord).order_by(CityPackRecord.pack_id.asc())
    return list((await session.scalars(query)).all())


async def load_pack_graph(
    session: AsyncSession,
    pack_id: str,
) -> tuple[CityPackRecord, list[StopZoneRecord], list[CorridorRecord]] | None:
    """Eagerly load a City Pack alongside all stop zones and directed corridors."""
    pack_record = await session.get(CityPackRecord, pack_id)
    if pack_record is None:
        return None
    stops_stmt = (
        select(StopZoneRecord)
        .where(StopZoneRecord.pack_id == pack_id)
        .order_by(StopZoneRecord.slug.asc())
    )
    corridors_stmt = (
        select(CorridorRecord)
        .where(CorridorRecord.pack_id == pack_id)
        .options(
            joinedload(CorridorRecord.origin_stop),
            joinedload(CorridorRecord.destination_stop),
        )
        .order_by(CorridorRecord.slug.asc())
    )
    stop_records = list((await session.scalars(stops_stmt)).all())
    corridor_records = list((await session.scalars(corridors_stmt)).all())
    return pack_record, stop_records, corridor_records


async def load_routing_inputs(
    session: AsyncSession,
    pack_id: str | None = None,
) -> tuple[list[StopZoneNode], list[CorridorEdge], list[CorridorGeometry]]:
    """Load pure-domain stop nodes, routing edges, and map-matching polylines."""
    metadata_stmt = select(CityPackRecord.pack_id, CityPackRecord.metadata_json)
    stops_stmt = select(StopZoneRecord)
    corridors_stmt = select(CorridorRecord).options(
        joinedload(CorridorRecord.origin_stop),
        joinedload(CorridorRecord.destination_stop),
    )
    if pack_id is not None:
        metadata_stmt = metadata_stmt.where(CityPackRecord.pack_id == pack_id)
        stops_stmt = stops_stmt.where(StopZoneRecord.pack_id == pack_id)
        corridors_stmt = corridors_stmt.where(CorridorRecord.pack_id == pack_id)
    stop_rows = (await session.scalars(stops_stmt)).all()
    corridor_rows = (await session.scalars(corridors_stmt)).all()
    stop_nodes = [to_stop_node(stop) for stop in stop_rows]
    metadata_by_pack = {key: metadata for key, metadata in await session.execute(metadata_stmt)}
    corridor_edges = [
        _to_corridor_edge(corridor, metadata_by_pack.get(corridor.pack_id, {}))
        for corridor in corridor_rows
    ]
    geometries = [_to_corridor_geometry(corridor) for corridor in corridor_rows]
    return stop_nodes, corridor_edges, geometries


@dataclass(frozen=True, slots=True)
class TripSubmitCommand:
    """Inputs required to persist an idempotent trip and tfare observation."""

    idempotency_key: str
    device_id: UUID
    origin_label: str
    destination_label: str
    vehicle_mode: VehicleMode
    fare_amount: int
    currency_code: str
    time_bucket: TimeBucket
    condition: TripCondition
    boarding_tip: str | None
    trace_points: list[TracePoint]
    driver_callout: str | None = None
    origin_coords: CoordinatePair | None = None
    destination_coords: CoordinatePair | None = None
    road_routing_enabled: bool = False
    osrm_base_url: str = "https://router.project-osrm.org"


async def record_trip_submission(
    session: AsyncSession,
    command: TripSubmitCommand,
) -> tuple[TripSubmissionRecord, SnappedTrace | None, str | None, bool]:
    """Persist an idempotent trip/fare report with privacy-trimmed map-matching."""
    existing = await session.scalar(
        select(TripSubmissionRecord).where(
            TripSubmissionRecord.idempotency_key == command.idempotency_key
        )
    )
    if existing is not None:
        return existing, None, None, True
    snapped_trace, matched_corridor = await _process_optional_trace(
        session,
        command=command,
    )
    submission = await _persist_new_trip(session, command, matched_corridor, snapped_trace)
    matched_slug = matched_corridor.slug if matched_corridor else None
    return submission, snapped_trace, matched_slug, False


async def _persist_new_trip(
    session: AsyncSession,
    command: TripSubmitCommand,
    matched_corridor: CorridorRecord | None,
    snapped_trace: SnappedTrace | None,
) -> TripSubmissionRecord:
    trimmed_wkt = _build_linestring_wkt(snapped_trace)
    cleaned_callout = (command.driver_callout or "").strip() or None
    submission = TripSubmissionRecord(
        idempotency_key=command.idempotency_key,
        device_id=command.device_id,
        corridor_id=matched_corridor.corridor_id if matched_corridor else None,
        origin_label=command.origin_label,
        destination_label=command.destination_label,
        vehicle_mode=command.vehicle_mode.value,
        fare_amount=command.fare_amount,
        currency_code=command.currency_code,
        time_bucket=command.time_bucket.value,
        condition=command.condition.value,
        trimmed_geom=WKTElement(trimmed_wkt, srid=4326) if trimmed_wkt else None,
        boarding_tip=command.boarding_tip,
        driver_callout=cleaned_callout,
    )
    session.add(submission)
    await session.flush()
    if matched_corridor is not None:
        if cleaned_callout:
            matched_corridor.callout_label = cleaned_callout
        await _refresh_corridor_stats(session, matched_corridor, command.vehicle_mode.value)
    return submission


async def compute_corridor_fare_summary(
    session: AsyncSession,
    *,
    origin_label: str,
    destination_label: str,
    origin_coords: CoordinatePair | None = None,
    destination_coords: CoordinatePair | None = None,
    currency_code: str = "NGN",
) -> FareSummary:
    """Summarize recent fares for one resolved directed pair, independent of label spelling."""
    stop_rows = list((await session.scalars(select(StopZoneRecord))).all())
    corridors = select_corridors_by_labels(
        stop_rows,
        origin_label,
        destination_label,
        origin_coords=origin_coords,
        destination_coords=destination_coords,
    )
    cutoff_time = datetime.now(UTC) - timedelta(days=45)
    trips_stmt = (
        select(TripSubmissionRecord)
        .where(
            TripSubmissionRecord.created_at >= cutoff_time,
            TripSubmissionRecord.corridor_id.in_(
                corridors.with_only_columns(CorridorRecord.corridor_id)
            ),
            TripSubmissionRecord.currency_code == currency_code,
        )
        .limit(100)
    )
    trip_rows = (await session.scalars(trips_stmt)).all()
    observations = [
        FareObservation(
            fare_amount=trip.fare_amount,
            vehicle_mode=VehicleMode(trip.vehicle_mode),
            condition=TripCondition(trip.condition),
            observed_at=trip.created_at,
            landmark_tip=trip.boarding_tip,
        )
        for trip in trip_rows
    ]
    return analyze_fare_observations(observations, currency_code=currency_code)


async def _process_optional_trace(
    session: AsyncSession,
    *,
    command: TripSubmitCommand,
) -> tuple[SnappedTrace | None, CorridorRecord | None]:
    if len(command.trace_points) < 2:
        corridor = await _match_corridor_for_command(session, command)
        return None, corridor
    stop_rows = list((await session.scalars(select(StopZoneRecord))).all())
    matching = select_corridors_by_labels(
        stop_rows,
        command.origin_label,
        command.destination_label,
        origin_coords=command.origin_coords,
        destination_coords=command.destination_coords,
    )
    corridors = (await session.scalars(matching)).all()
    geometries = [_to_corridor_geometry(record) for record in corridors]
    stop_nodes = [to_stop_node(row) for row in stop_rows]
    cleaned = sanitize_and_trim_trace(command.trace_points, stop_nodes)
    snapped = LocalCorridorMatcher().match_trace(cleaned.points, geometries)
    corridor = await _resolve_and_bump_corridor(session, snapped, command.device_id, corridors)
    if snapped.matched_corridor_slug is None and command.road_routing_enabled:
        road_coords = await snap_trace_to_roads(cleaned.points, base_url=command.osrm_base_url)
        if road_coords and len(road_coords) >= 2:
            cells = tuple(dict.fromkeys(h3.latlng_to_cell(lat, lon, 8) for lon, lat in road_coords))
            snapped = SnappedTrace(None, tuple(road_coords), 1.0, 0.0, cells)
    if corridor is None:
        corridor = await _match_corridor_for_command(session, command)
    return snapped, corridor


async def _match_corridor_for_command(
    session: AsyncSession,
    command: TripSubmitCommand,
) -> CorridorRecord | None:
    return await match_or_create_corridor_by_labels(
        session,
        origin_label=command.origin_label,
        destination_label=command.destination_label,
        vehicle_mode=command.vehicle_mode.value,
        fare_amount=command.fare_amount,
        origin_coords=command.origin_coords,
        destination_coords=command.destination_coords,
        driver_callout=command.driver_callout,
        road_routing_enabled=command.road_routing_enabled,
        osrm_base_url=command.osrm_base_url,
    )


async def _resolve_and_bump_corridor(
    session: AsyncSession,
    snapped: SnappedTrace,
    device_id: UUID,
    corridors: Sequence[CorridorRecord],
) -> CorridorRecord | None:
    candidates = [_to_dedup_candidate(corridor) for corridor in corridors]
    decision = match_or_merge_corridor(snapped, candidates)
    target_slug = decision.matched_corridor_slug or snapped.matched_corridor_slug
    if target_slug is None:
        return None
    matched = next((row for row in corridors if row.slug == target_slug), None)
    if matched is None:
        return None
    existing_from_device = await session.scalar(
        select(TripSubmissionRecord.submission_id)
        .where(
            TripSubmissionRecord.corridor_id == matched.corridor_id,
            TripSubmissionRecord.device_id == device_id,
        )
        .limit(1)
    )
    if existing_from_device is None:
        matched.confirmation_count += 1
        if matched.confirmation_count >= 3 and matched.verification_status != "community_traced":
            matched.verification_status = "verified"
    matched.updated_at = datetime.now(UTC)
    return matched


async def _refresh_corridor_stats(
    session: AsyncSession,
    corridor: CorridorRecord,
    new_mode: str,
) -> None:
    if new_mode not in corridor.vehicle_modes:
        corridor.vehicle_modes = [*corridor.vehicle_modes, new_mode]
    recent_trips = (
        await session.scalars(
            select(TripSubmissionRecord)
            .where(TripSubmissionRecord.corridor_id == corridor.corridor_id)
            .order_by(TripSubmissionRecord.created_at.desc())
            .limit(40)
        )
    ).all()
    if not recent_trips:
        return
    observations = [
        FareObservation(
            fare_amount=trip.fare_amount,
            vehicle_mode=VehicleMode(trip.vehicle_mode),
            condition=TripCondition(trip.condition),
            observed_at=trip.created_at,
        )
        for trip in recent_trips
    ]
    summary = analyze_fare_observations(observations)
    if summary.sample_count >= 1:
        corridor.off_peak_fare_min = summary.p25_fare
        corridor.off_peak_fare_max = summary.median_fare
        corridor.peak_fare_min = summary.median_fare
        corridor.peak_fare_max = max(summary.median_fare, summary.p75_fare)
        corridor.confidence_score = max(corridor.confidence_score, summary.confidence_score)
        if corridor.verification_status == "seeded":
            corridor.verification_status = "crowdsourced"
    corridor.updated_at = datetime.now(UTC)


def _to_corridor_edge(corridor: CorridorRecord, metadata: dict[str, object]) -> CorridorEdge:
    line_shape = to_shape(corridor.path_geom)
    assert isinstance(line_shape, LineString)
    coords = tuple((float(lon_val), float(lat_val)) for lon_val, lat_val in line_shape.coords)
    modes = tuple(VehicleMode(slug) for slug in corridor.vehicle_modes)
    return CorridorEdge(
        slug=corridor.slug,
        origin_slug=corridor.origin_stop.slug,
        destination_slug=corridor.destination_stop.slug,
        callout_label=corridor.callout_label,
        vehicle_modes=modes,
        fare_min=corridor.off_peak_fare_min,
        fare_max=corridor.peak_fare_max,
        estimated_minutes=corridor.estimated_minutes,
        headway_minutes=corridor.headway_minutes,
        coordinates=coords,
        verification_status=corridor.verification_status,
        intermediate_stop_slugs=declared_stop_slugs(metadata, corridor),
    )


def _to_corridor_geometry(corridor: CorridorRecord) -> CorridorGeometry:
    line_shape = to_shape(corridor.path_geom)
    assert isinstance(line_shape, LineString)
    coords = tuple((float(lon_val), float(lat_val)) for lon_val, lat_val in line_shape.coords)
    return CorridorGeometry(corridor_slug=corridor.slug, coordinates=coords)


def _to_dedup_candidate(corridor: CorridorRecord) -> CorridorMatchCandidate:
    line_shape = to_shape(corridor.path_geom)
    assert isinstance(line_shape, LineString)
    coords: list[CoordinatePair] = [
        (float(lon_val), float(lat_val)) for lon_val, lat_val in line_shape.coords
    ]
    return CorridorMatchCandidate(
        corridor_slug=corridor.slug,
        h3_cells_res8=frozenset(corridor.h3_cells_res8),
        start_coordinate=coords[0],
        end_coordinate=coords[-1],
        distinct_device_count=corridor.confirmation_count,
    )


def _build_linestring_wkt(snapped: SnappedTrace | None) -> str | None:
    if snapped is None or len(snapped.snapped_coordinates) < 2:
        return None
    points_text = ", ".join(
        f"{lon_val} {lat_val}" for lon_val, lat_val in snapped.snapped_coordinates
    )
    return f"LINESTRING({points_text})"
