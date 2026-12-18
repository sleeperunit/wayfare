"""City Pack JSON Schema validation and idempotent PostGIS database seeding."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from uuid import UUID

import h3
import jsonschema
from geoalchemy2.elements import WKTElement
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import PackValidationError
from wayfare.domain.models import CoordinatePair
from wayfare.infrastructure.orm_models import CityPackRecord, CorridorRecord, StopZoneRecord
from wayfare.infrastructure.pack_metadata import CORRIDOR_STOPS_KEY

JsonDict = dict[str, object]


def validate_and_load_pack(pack_path: Path, schema_path: Path) -> JsonDict:
    """Read, JSON-Schema-validate, and cross-check a declarative City Pack file.

    Args:
        pack_path: Path to the City Pack JSON document.
        schema_path: Path to `city_pack.schema.json`.

    Returns:
        Validated City Pack dictionary.

    Raises:
        PackValidationError: If JSON fails schema validation or landmark references.
    """
    schema_payload = json.loads(schema_path.read_text(encoding="utf-8"))
    pack_payload: JsonDict = json.loads(pack_path.read_text(encoding="utf-8"))
    try:
        jsonschema.validate(instance=pack_payload, schema=schema_payload)
    except jsonschema.ValidationError as schema_error:
        raise PackValidationError(
            f"Pack {pack_path.name} failed schema validation: {schema_error.message}"
        ) from schema_error
    _validate_landmark_references(pack_payload, pack_path.name)
    return pack_payload


def load_validated_packs_from_directory(packs_directory: Path) -> list[JsonDict]:
    """Synchronously read and validate all City Pack JSON files in a directory."""
    schema_path = packs_directory / "schema" / "city_pack.schema.json"
    return [
        validate_and_load_pack(pack_file, schema_path)
        for pack_file in sorted(packs_directory.glob("*.json"))
    ]


async def seed_packs_from_directory(session: AsyncSession, packs_directory: Path) -> list[str]:
    """Idempotently validate and upsert all City Packs in a directory into PostGIS.

    Args:
        session: Active async SQLAlchemy session (caller manages transaction).
        packs_directory: Directory holding `*.json` packs and `schema/city_pack.schema.json`.

    Returns:
        List of seeded `pack_id` identifiers.
    """
    validated_packs = await asyncio.to_thread(load_validated_packs_from_directory, packs_directory)
    seeded_ids: list[str] = []
    for pack_payload in validated_packs:
        pack_id = await upsert_city_pack(session, pack_payload)
        seeded_ids.append(pack_id)
    return seeded_ids


async def upsert_city_pack(session: AsyncSession, pack_payload: JsonDict) -> str:
    """Upsert one validated City Pack, its stop zones, and seeded corridors.

    Args:
        session: Active async database session.
        pack_payload: Validated City Pack dictionary.

    Returns:
        The persisted `pack_id`.
    """
    pack_id = str(pack_payload["pack_id"])
    await _upsert_pack_header(session, pack_payload)
    stops_by_slug = await _upsert_stop_zones(session, pack_id, pack_payload)
    await _upsert_corridors(session, pack_id, pack_payload, stops_by_slug)
    return pack_id


def _validate_landmark_references(pack_payload: JsonDict, pack_name: str) -> None:
    landmarks = _expect_dict_list(pack_payload.get("landmarks"))
    known_slugs = {str(entry["slug"]) for entry in landmarks}
    for corridor in _expect_dict_list(pack_payload.get("seed_corridors")):
        _validate_corridor_stops(corridor, known_slugs, pack_name)


def _validate_corridor_stops(
    corridor: JsonDict,
    known_slugs: set[str],
    pack_name: str,
) -> None:
    origin_slug = str(corridor["origin_slug"])
    destination_slug = str(corridor["destination_slug"])
    if origin_slug not in known_slugs or destination_slug not in known_slugs:
        raise PackValidationError(f"Unknown landmark slug in {pack_name}: {corridor['slug']}")
    for stop_slug in _expect_str_list(corridor.get("intermediate_stop_slugs")):
        if stop_slug not in known_slugs:
            raise PackValidationError(f"Unknown intermediate stop {stop_slug} in {pack_name}")


async def _upsert_pack_header(session: AsyncSession, pack_payload: JsonDict) -> None:
    pack_id = str(pack_payload["pack_id"])
    existing = await session.get(CityPackRecord, pack_id)
    bbox_dict = _expect_dict(pack_payload["bounding_box"])
    bbox_wkt = _polygon_wkt(bbox_dict)
    metadata = {
        "country_code": pack_payload["country_code"],
        "bounding_box": bbox_dict,
        "vehicle_modes": pack_payload["vehicle_modes"],
        CORRIDOR_STOPS_KEY: {
            str(corridor["slug"]): _expect_str_list(corridor.get("intermediate_stop_slugs"))
            for corridor in _expect_dict_list(pack_payload.get("seed_corridors"))
        },
    }
    if existing is None:
        session.add(
            CityPackRecord(
                pack_id=pack_id,
                version=str(pack_payload["version"]),
                display_name=str(pack_payload["display_name"]),
                currency_code=str(pack_payload["currency_code"]),
                currency_symbol=str(pack_payload["currency_symbol"]),
                timezone=str(pack_payload["timezone"]),
                bbox_geom=WKTElement(bbox_wkt, srid=4326),
                metadata_json=metadata,
            )
        )
        return
    existing.version = str(pack_payload["version"])
    existing.display_name = str(pack_payload["display_name"])
    existing.currency_code = str(pack_payload["currency_code"])
    existing.currency_symbol = str(pack_payload["currency_symbol"])
    existing.timezone = str(pack_payload["timezone"])
    existing.bbox_geom = WKTElement(bbox_wkt, srid=4326)
    existing.metadata_json = {**existing.metadata_json, **metadata}


async def _upsert_stop_zones(
    session: AsyncSession,
    pack_id: str,
    pack_payload: JsonDict,
) -> dict[str, StopZoneRecord]:
    query = select(StopZoneRecord).where(StopZoneRecord.pack_id == pack_id)
    existing_rows = {record.slug: record for record in (await session.scalars(query)).all()}
    stops_by_slug: dict[str, StopZoneRecord] = {}
    for landmark in _expect_dict_list(pack_payload.get("landmarks")):
        slug = str(landmark["slug"])
        latitude = _as_float(landmark["latitude"])
        longitude = _as_float(landmark["longitude"])
        h3_cell = h3.latlng_to_cell(latitude, longitude, 8)
        point_wkt = f"POINT({longitude} {latitude})"
        record = existing_rows.get(slug)
        if record is None:
            record = StopZoneRecord(
                pack_id=pack_id,
                slug=slug,
                name=str(landmark["name"]),
                aliases=_expect_str_list(landmark.get("aliases")),
                zone_name=str(landmark["zone_name"]),
                boarding_hint=str(landmark["boarding_hint"]),
                centroid=WKTElement(point_wkt, srid=4326),
                radius_meters=85.0,
                h3_cell_res8=h3_cell,
            )
            session.add(record)
        else:
            record.name = str(landmark["name"])
            record.aliases = _expect_str_list(landmark.get("aliases"))
            record.zone_name = str(landmark["zone_name"])
            record.boarding_hint = str(landmark["boarding_hint"])
            record.centroid = WKTElement(point_wkt, srid=4326)
            record.h3_cell_res8 = h3_cell
        stops_by_slug[slug] = record
    await session.flush()
    return stops_by_slug


async def _upsert_corridors(
    session: AsyncSession,
    pack_id: str,
    pack_payload: JsonDict,
    stops_by_slug: dict[str, StopZoneRecord],
) -> None:
    query = select(CorridorRecord).where(CorridorRecord.pack_id == pack_id)
    existing_rows = {record.slug: record for record in (await session.scalars(query)).all()}
    for corridor in _expect_dict_list(pack_payload.get("seed_corridors")):
        slug = str(corridor["slug"])
        coords = _parse_coordinate_pairs(corridor["coordinates"])
        line_wkt = _linestring_wkt(coords)
        h3_cells = _corridor_h3_cells(coords)
        origin_id = stops_by_slug[str(corridor["origin_slug"])].stop_id
        destination_id = stops_by_slug[str(corridor["destination_slug"])].stop_id
        record = existing_rows.get(slug)
        if record is None:
            session.add(
                _new_corridor_record(
                    pack_id=pack_id,
                    corridor=corridor,
                    origin_id=origin_id,
                    destination_id=destination_id,
                    line_wkt=line_wkt,
                    h3_cells=h3_cells,
                )
            )
            continue
        _update_corridor_record(record, corridor, origin_id, destination_id, line_wkt, h3_cells)


def _new_corridor_record(
    *,
    pack_id: str,
    corridor: JsonDict,
    origin_id: UUID,
    destination_id: UUID,
    line_wkt: str,
    h3_cells: list[str],
) -> CorridorRecord:
    return CorridorRecord(
        pack_id=pack_id,
        slug=str(corridor["slug"]),
        origin_stop_id=origin_id,
        destination_stop_id=destination_id,
        callout_label=str(corridor["callout_label"]),
        vehicle_modes=_expect_str_list(corridor.get("vehicle_modes")),
        path_geom=WKTElement(line_wkt, srid=4326),
        h3_cells_res8=h3_cells,
        off_peak_fare_min=_as_int(corridor["off_peak_fare_min"]),
        off_peak_fare_max=_as_int(corridor["off_peak_fare_max"]),
        peak_fare_min=_as_int(corridor["peak_fare_min"]),
        peak_fare_max=_as_int(corridor["peak_fare_max"]),
        headway_minutes=_as_int(corridor["headway_minutes"]),
        estimated_minutes=_as_int(corridor["estimated_minutes"]),
        confirmation_count=1,
        verification_status="seeded",
        confidence_score=0.75,
    )


def _update_corridor_record(
    record: CorridorRecord,
    corridor: JsonDict,
    origin_id: UUID,
    destination_id: UUID,
    line_wkt: str,
    h3_cells: list[str],
) -> None:
    if record.verification_status == "community_traced":
        return
    record.origin_stop_id = origin_id
    record.destination_stop_id = destination_id
    record.vehicle_modes = _expect_str_list(corridor.get("vehicle_modes"))
    record.path_geom = WKTElement(line_wkt, srid=4326)
    record.h3_cells_res8 = h3_cells
    if record.verification_status == "seeded":
        record.callout_label = str(corridor["callout_label"])
        record.off_peak_fare_min = _as_int(corridor["off_peak_fare_min"])
        record.off_peak_fare_max = _as_int(corridor["off_peak_fare_max"])
        record.peak_fare_min = _as_int(corridor["peak_fare_min"])
        record.peak_fare_max = _as_int(corridor["peak_fare_max"])
    record.headway_minutes = _as_int(corridor["headway_minutes"])
    record.estimated_minutes = _as_int(corridor["estimated_minutes"])


def _polygon_wkt(bbox_dict: JsonDict) -> str:
    min_lon = _as_float(bbox_dict["min_lon"])
    min_lat = _as_float(bbox_dict["min_lat"])
    max_lon = _as_float(bbox_dict["max_lon"])
    max_lat = _as_float(bbox_dict["max_lat"])
    ring = (
        f"{min_lon} {min_lat}, {max_lon} {min_lat}, "
        f"{max_lon} {max_lat}, {min_lon} {max_lat}, {min_lon} {min_lat}"
    )
    return f"POLYGON(({ring}))"


def _linestring_wkt(coords: list[CoordinatePair]) -> str:
    vertex_text = ", ".join(f"{lon_val} {lat_val}" for lon_val, lat_val in coords)
    return f"LINESTRING({vertex_text})"


def _corridor_h3_cells(coords: list[CoordinatePair]) -> list[str]:
    seen_cells: dict[str, None] = {}
    for lon_val, lat_val in coords:
        seen_cells[h3.latlng_to_cell(lat_val, lon_val, 8)] = None
    return list(seen_cells.keys())


def _parse_coordinate_pairs(raw_value: object) -> list[CoordinatePair]:
    if not isinstance(raw_value, list):
        raise PackValidationError("Corridor coordinates must be a list")
    pairs: list[CoordinatePair] = []
    for pair in raw_value:
        if not isinstance(pair, list) or len(pair) != 2:
            raise PackValidationError("Corridor coordinate must be [lon, lat]")
        pairs.append((_as_float(pair[0]), _as_float(pair[1])))
    return pairs


def _expect_dict(raw_value: object) -> JsonDict:
    if not isinstance(raw_value, dict):
        raise PackValidationError("Expected JSON object in City Pack")
    return raw_value


def _expect_dict_list(raw_value: object) -> list[JsonDict]:
    if not isinstance(raw_value, list):
        return []
    return [entry for entry in raw_value if isinstance(entry, dict)]


def _expect_str_list(raw_value: object) -> list[str]:
    if not isinstance(raw_value, list):
        return []
    return [str(entry) for entry in raw_value]


def _as_float(raw_value: object) -> float:
    if isinstance(raw_value, int | float):
        return float(raw_value)
    return float(str(raw_value))


def _as_int(raw_value: object) -> int:
    if isinstance(raw_value, int | float):
        return int(raw_value)
    return int(str(raw_value))
