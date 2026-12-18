"""Compile PostGIS transit graphs into offline PWA bundles, GeoJSON, and GTFS-Frequency."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import zipfile
from collections.abc import Sequence
from uuid import UUID

from geoalchemy2.shape import to_shape
from shapely.geometry import LineString, Point

from wayfare.infrastructure.orm_models import CityPackRecord, CorridorRecord, StopZoneRecord
from wayfare.infrastructure.pack_metadata import declared_stop_slugs, public_pack_metadata

JsonDict = dict[str, object]


def compile_offline_bundle(
    pack_record: CityPackRecord,
    stop_records: Sequence[StopZoneRecord],
    corridor_records: Sequence[CorridorRecord],
) -> tuple[JsonDict, str]:
    """Build a compact versioned offline PWA City Pack payload and deterministic ETag.

    Args:
        pack_record: CityPack metadata row.
        stop_records: Canonical StopZone rows belonging to the pack.
        corridor_records: Corridor rows belonging to the pack.

    Returns:
        Tuple of (bundle dictionary, quoted ETag string).
    """
    stops_by_id = {stop.stop_id: stop for stop in stop_records}
    bundle_payload: JsonDict = {
        "pack_id": pack_record.pack_id,
        "version": pack_record.version,
        "display_name": pack_record.display_name,
        "currency_code": pack_record.currency_code,
        "currency_symbol": pack_record.currency_symbol,
        "timezone": pack_record.timezone,
        "metadata": public_pack_metadata(pack_record.metadata_json),
        "stops": [_serialize_stop_bundle(stop) for stop in stop_records],
        "corridors": [
            _serialize_corridor_bundle(corridor, stops_by_id, pack_record.metadata_json)
            for corridor in corridor_records
        ],
    }
    digest = hashlib.sha256(
        json.dumps(bundle_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()[:24]
    return bundle_payload, f'"{pack_record.pack_id}-{digest}"'


def export_geojson_feature_collection(
    pack_record: CityPackRecord,
    stop_records: Sequence[StopZoneRecord],
    corridor_records: Sequence[CorridorRecord],
) -> JsonDict:
    """Export stop zones and transit corridors as a standard RFC 7946 GeoJSON FeatureCollection."""
    stop_features = [_stop_geojson_feature(pack_record.pack_id, stop) for stop in stop_records]
    corridor_features = [
        _corridor_geojson_feature(pack_record.pack_id, corridor) for corridor in corridor_records
    ]
    return {"type": "FeatureCollection", "features": [*stop_features, *corridor_features]}


def _stop_geojson_feature(pack_id: str, stop: StopZoneRecord) -> JsonDict:
    point_shape = to_shape(stop.centroid)
    assert isinstance(point_shape, Point)
    return {
        "type": "Feature",
        "id": str(stop.stop_id),
        "geometry": {
            "type": "Point",
            "coordinates": [round(point_shape.x, 6), round(point_shape.y, 6)],
        },
        "properties": {
            "feature_kind": "stop_zone",
            "pack_id": pack_id,
            "slug": stop.slug,
            "name": stop.name,
            "aliases": stop.aliases,
            "zone_name": stop.zone_name,
            "boarding_hint": stop.boarding_hint,
            "radius_meters": stop.radius_meters,
            "h3_cell_res8": stop.h3_cell_res8,
        },
    }


def _corridor_geojson_feature(pack_id: str, corridor: CorridorRecord) -> JsonDict:
    line_shape = to_shape(corridor.path_geom)
    assert isinstance(line_shape, LineString)
    return {
        "type": "Feature",
        "id": str(corridor.corridor_id),
        "geometry": {
            "type": "LineString",
            "coordinates": [
                [round(lon_val, 6), round(lat_val, 6)] for lon_val, lat_val in line_shape.coords
            ],
        },
        "properties": {
            "feature_kind": "corridor",
            "pack_id": pack_id,
            "slug": corridor.slug,
            "callout_label": corridor.callout_label,
            "vehicle_modes": corridor.vehicle_modes,
            "off_peak_fare_min": corridor.off_peak_fare_min,
            "off_peak_fare_max": corridor.off_peak_fare_max,
            "peak_fare_min": corridor.peak_fare_min,
            "peak_fare_max": corridor.peak_fare_max,
            "verification_status": corridor.verification_status,
            "confidence_score": corridor.confidence_score,
        },
    }


def export_gtfs_frequency_zip(
    pack_record: CityPackRecord,
    stop_records: Sequence[StopZoneRecord],
    corridor_records: Sequence[CorridorRecord],
) -> bytes:
    """Export informal transit network as an ODbL-compliant GTFS-Frequency zip archive."""
    buffer = io.BytesIO()
    stops_by_id = {stop.stop_id: stop for stop in stop_records}
    with zipfile.ZipFile(buffer, mode="w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("agency.txt", _gtfs_agency_csv(pack_record))
        archive.writestr("calendar.txt", _gtfs_calendar_csv())
        archive.writestr("stops.txt", _gtfs_stops_csv(stop_records))
        archive.writestr("routes.txt", _gtfs_routes_csv(pack_record, corridor_records))
        archive.writestr("trips.txt", _gtfs_trips_csv(corridor_records))
        archive.writestr("stop_times.txt", _gtfs_stop_times_csv(corridor_records, stops_by_id))
        archive.writestr("frequencies.txt", _gtfs_frequencies_csv(corridor_records))
        archive.writestr("fare_attributes.txt", _gtfs_fares_csv(pack_record, corridor_records))
    return buffer.getvalue()


def _serialize_stop_bundle(stop: StopZoneRecord) -> JsonDict:
    point_shape = to_shape(stop.centroid)
    assert isinstance(point_shape, Point)
    return {
        "stop_id": str(stop.stop_id),
        "slug": stop.slug,
        "name": stop.name,
        "aliases": stop.aliases,
        "zone_name": stop.zone_name,
        "boarding_hint": stop.boarding_hint,
        "latitude": round(point_shape.y, 6),
        "longitude": round(point_shape.x, 6),
        "radius_meters": stop.radius_meters,
        "h3_cell_res8": stop.h3_cell_res8,
    }


def _serialize_corridor_bundle(
    corridor: CorridorRecord,
    stops_by_id: dict[UUID, StopZoneRecord],
    metadata: JsonDict,
) -> JsonDict:
    line_shape = to_shape(corridor.path_geom)
    assert isinstance(line_shape, LineString)
    origin_stop = stops_by_id[corridor.origin_stop_id]
    destination_stop = stops_by_id[corridor.destination_stop_id]
    return {
        "corridor_id": str(corridor.corridor_id),
        "slug": corridor.slug,
        "origin_slug": origin_stop.slug,
        "destination_slug": destination_stop.slug,
        "intermediate_stop_slugs": list(declared_stop_slugs(metadata, corridor)),
        "callout_label": corridor.callout_label,
        "vehicle_modes": corridor.vehicle_modes,
        "coordinates": [
            [round(lon_val, 6), round(lat_val, 6)] for lon_val, lat_val in line_shape.coords
        ],
        "h3_cells_res8": corridor.h3_cells_res8,
        "off_peak_fare_min": corridor.off_peak_fare_min,
        "off_peak_fare_max": corridor.off_peak_fare_max,
        "peak_fare_min": corridor.peak_fare_min,
        "peak_fare_max": corridor.peak_fare_max,
        "headway_minutes": corridor.headway_minutes,
        "estimated_minutes": corridor.estimated_minutes,
        "confirmation_count": corridor.confirmation_count,
        "verification_status": corridor.verification_status,
        "confidence_score": corridor.confidence_score,
        "updated_at": corridor.updated_at.isoformat(),
    }


def _render_csv(headers: list[str], rows: Sequence[Sequence[object]]) -> str:
    output = io.StringIO()
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(headers)
    writer.writerows(rows)
    return output.getvalue()


def _gtfs_agency_csv(pack_record: CityPackRecord) -> str:
    return _render_csv(
        ["agency_id", "agency_name", "agency_url", "agency_timezone"],
        [
            [
                pack_record.pack_id,
                pack_record.display_name,
                "https://wayfare.local",
                pack_record.timezone,
            ]
        ],
    )


def _gtfs_calendar_csv() -> str:
    return _render_csv(
        [
            "service_id",
            "monday",
            "tuesday",
            "wednesday",
            "thursday",
            "friday",
            "saturday",
            "sunday",
            "start_date",
            "end_date",
        ],
        [["daily", 1, 1, 1, 1, 1, 1, 1, "20260101", "20281231"]],
    )


def _gtfs_stops_csv(stop_records: Sequence[StopZoneRecord]) -> str:
    rows: list[list[object]] = []
    for stop in stop_records:
        point_shape = to_shape(stop.centroid)
        assert isinstance(point_shape, Point)
        rows.append([stop.slug, stop.name, round(point_shape.y, 6), round(point_shape.x, 6)])
    return _render_csv(["stop_id", "stop_name", "stop_lat", "stop_lon"], rows)


def _gtfs_routes_csv(
    pack_record: CityPackRecord,
    corridor_records: Sequence[CorridorRecord],
) -> str:
    rows = [
        [
            corridor.slug,
            pack_record.pack_id,
            corridor.callout_label or corridor.slug,
            corridor.callout_label or corridor.slug,
            3,
        ]
        for corridor in corridor_records
    ]
    return _render_csv(
        ["route_id", "agency_id", "route_short_name", "route_long_name", "route_type"],
        rows,
    )


def _gtfs_trips_csv(corridor_records: Sequence[CorridorRecord]) -> str:
    rows = [
        [corridor.slug, "daily", f"trip-{corridor.slug}", corridor.callout_label]
        for corridor in corridor_records
    ]
    return _render_csv(["route_id", "service_id", "trip_id", "trip_headsign"], rows)


def _gtfs_stop_times_csv(
    corridor_records: Sequence[CorridorRecord],
    stops_by_id: dict[UUID, StopZoneRecord],
) -> str:
    rows: list[list[object]] = []
    for corridor in corridor_records:
        origin_slug = stops_by_id[corridor.origin_stop_id].slug
        dest_slug = stops_by_id[corridor.destination_stop_id].slug
        arrival_end = _format_gtfs_minutes(corridor.estimated_minutes)
        rows.append([f"trip-{corridor.slug}", "06:00:00", "06:00:00", origin_slug, 1])
        rows.append([f"trip-{corridor.slug}", arrival_end, arrival_end, dest_slug, 2])
    return _render_csv(
        ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
        rows,
    )


def _gtfs_frequencies_csv(corridor_records: Sequence[CorridorRecord]) -> str:
    rows = [
        [f"trip-{corridor.slug}", "06:00:00", "21:30:00", max(60, corridor.headway_minutes * 60), 0]
        for corridor in corridor_records
    ]
    return _render_csv(
        ["trip_id", "start_time", "end_time", "headway_secs", "exact_times"],
        rows,
    )


def _gtfs_fares_csv(
    pack_record: CityPackRecord,
    corridor_records: Sequence[CorridorRecord],
) -> str:
    rows = [
        [corridor.slug, corridor.peak_fare_max, pack_record.currency_code, 0, 0]
        for corridor in corridor_records
    ]
    return _render_csv(
        ["fare_id", "price", "currency_type", "payment_method", "transfers"],
        rows,
    )


def _format_gtfs_minutes(minutes_offset: int) -> str:
    total_minutes = 6 * 60 + max(1, minutes_offset)
    hours_part, minutes_part = divmod(total_minutes, 60)
    return f"{hours_part:02d}:{minutes_part:02d}:00"
