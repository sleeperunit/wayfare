"""Stream licensed Nigerian place extracts and locate them inside administrative polygons."""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from shapely import STRtree
from shapely.geometry import Point, shape
from shapely.geometry.base import BaseGeometry

from wayfare.domain.places import Place, normalize_place

Source = Literal["osm", "overture", "grid3", "community"]
_GRID3_CREDIT = (
    "eHealth Africa and Proxy Logics. 2020. Schools in Nigeria. GRID3. "
    "https://grid3.gov.ng/ [CC BY; names and coordinates normalized]"
)
_CREDIT = "© OpenStreetMap contributors"
_MAX_LINE = 16 * 1024 * 1024
_GENERIC_RESIDENTIAL_NAMES = {
    "compound",
    "name",
    "residential",
    "residential area",
    "residential areas",
    "residential building",
    "village",
    "unnamed",
    "unknown",
}
_KINDS = (
    "amenity",
    "place",
    "public_transport",
    "shop",
    "tourism",
    "leisure",
    "office",
    "historic",
    "railway",
    "aeroway",
    "highway",
    "building",
    "natural",
    "landuse",
    "man_made",
)


class SourcePlace(BaseModel):
    """Interchange record before the authoritative spatial join."""

    model_config = ConfigDict(str_strip_whitespace=True, allow_inf_nan=False, extra="forbid")
    id: str = Field(min_length=1, max_length=256)
    name: str = Field(min_length=1, max_length=512)
    aliases: list[str] = Field(default_factory=list, max_length=128)
    kind: str = Field(min_length=1, max_length=128)
    longitude: float = Field(strict=True, ge=-180, le=180)
    latitude: float = Field(strict=True, ge=-90, le=90)
    state: str = ""
    locality: str = Field(default="", max_length=512)
    address: str = Field(default="", max_length=1024)
    attribution: str = Field(min_length=1, max_length=1024)


class _SchoolLabels(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    globalid: UUID
    name: str | None
    poi_type: Literal["School"]
    wardname: str | None


class _SchoolPoint(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, strict=True)
    type: Literal["Point"]
    coordinates: tuple[float, float]


class _SchoolFeature(BaseModel):
    type: Literal["Feature"]
    properties: _SchoolLabels
    geometry: _SchoolPoint


@dataclass(frozen=True, slots=True)
class Boundaries:
    """Geographic area names aligned with the spatial index in input order."""

    names: tuple[str, ...]
    tree: STRtree

    @classmethod
    def load(cls, path: Path, level: Literal["ADM1", "ADM2"]) -> Boundaries:
        """Read a complete Nigeria geoBoundaries FeatureCollection, rejecting invalid shapes."""
        features = json.loads(path.read_bytes())["features"]
        expected = 37 if level == "ADM1" else 774
        if len(features) != expected:
            raise ValueError(f"Expected {expected} Nigerian {level} polygons")
        names: list[str] = []
        areas: list[BaseGeometry] = []
        for feature in features:
            properties = feature["properties"]
            if properties["shapeGroup"] != "NGA" or properties["shapeType"] != level:
                raise ValueError(f"Expected Nigerian {level} boundaries")
            area = shape(feature["geometry"])
            if (
                not area.is_valid
                or area.is_empty
                or area.geom_type not in {"Polygon", "MultiPolygon"}
            ):
                raise ValueError(f"Invalid polygon for {properties['shapeName']}")
            areas.append(area)
            names.append(properties["shapeName"])
        return cls(tuple(names), STRtree(areas))

    def lookup(self, point: Point) -> str:
        """Do not assign out-of-country places to the nearest Nigerian state."""
        hits = self.tree.query(point, predicate="intersects")
        return self.names[int(min(hits))] if len(hits) else ""


@dataclass(frozen=True, slots=True)
class PlaceExtract:
    """One source and optional state scope, independent of the routing graph."""

    source: Source
    files: tuple[Path, ...]
    states: Boundaries
    districts: Boundaries | None = None
    state: str | None = None

    def records(self) -> Iterator[Place]:
        """Stream geolocated, named, searchable places; malformed input aborts the import."""
        for path in self.files:
            for record in _read_records(path, self.source):
                place = self.locate(record)
                if place is not None:
                    yield place

    def locate(self, record: SourcePlace) -> Place | None:
        """Assign state and LGA by containment, preserving provider locality and attribution."""
        point = Point(record.longitude, record.latitude)
        state = _state_code(self.states.lookup(point))
        if not state or (self.state and self.state != state) or not normalize_place(record.name):
            return None
        district = self.districts.lookup(point) if self.districts else ""

        return Place(
            id=f"{self.source}:{record.id}",
            name=record.name,
            aliases=tuple(dict.fromkeys(alias for alias in record.aliases if alias)),
            kind=record.kind,
            latitude=record.latitude,
            longitude=record.longitude,
            state=state,
            locality=record.locality,
            district=district,
            address=record.address,
            source=self.source,
            attribution=record.attribution,
        )


def _state_code(name: str) -> str:
    if "capital territory" in name.casefold():
        return "fct"
    return normalize_place(name).replace(" ", "-")


def _read_records(path: Path, source: Source) -> Iterator[SourcePlace]:
    with path.open("rb") as stream:
        line_number = 0
        while line := stream.readline(_MAX_LINE + 1):
            line_number += 1
            if len(line) > _MAX_LINE:
                raise ValueError(f"Oversized record: {path}:{line_number}")
            try:
                raw = line.removeprefix(b"\x1e")
                record = _parse_record(raw, source)
            except (KeyError, ValueError, TypeError) as error:
                raise ValueError(f"Invalid {source} record at {path}:{line_number}") from error
            if record is not None:
                yield record


def _parse_record(raw: bytes, source: Source) -> SourcePlace | None:
    match source:
        case "osm":
            return _osm_place(json.loads(raw))
        case "grid3":
            return _grid3_school(_SchoolFeature.model_validate_json(raw))
        case "overture" | "community":
            return SourcePlace.model_validate_json(raw)


def _grid3_school(feature: _SchoolFeature) -> SourcePlace | None:
    labels = feature.properties
    name = labels.name or ""
    if normalize_place(name) in {
        "",
        "na",
        "n a",
        "unknown",
        "school",
        "primary school",
        "secondary school",
    }:
        return None
    longitude, latitude = feature.geometry.coordinates
    return SourcePlace(
        id=str(labels.globalid),
        name=name,
        kind="school",
        locality=labels.wardname or "",
        longitude=longitude,
        latitude=latitude,
        attribution=_GRID3_CREDIT,
    )


def _osm_place(feature: object) -> SourcePlace | None:
    if not isinstance(feature, dict):
        raise ValueError("Expected a GeoJSON object")
    properties = feature.get("properties")
    if feature.get("type") != "Feature" or not isinstance(properties, dict):
        raise ValueError("Expected one GeoJSON feature per line")
    fields = _osm_fields(dict(properties))
    address = _address(fields)
    name = fields.get("name") or fields.get("name_en") or address
    coordinates = feature.get("geometry")
    if not name or not isinstance(coordinates, dict) or _is_unnamed_settlement(fields, name):
        return None
    geometry = shape(coordinates)
    if geometry.is_empty:
        return None
    point = _representative_point(geometry)
    return SourcePlace(
        id=_osm_id(fields, geometry.geom_type),
        name=name,
        kind=_osm_kind(fields, name),
        aliases=_aliases(fields, name),
        address=address if name != address else "",
        locality=fields.get("addr_city", ""),
        longitude=point.x,
        latitude=point.y,
        attribution=_CREDIT,
    )


def _osm_fields(properties: dict[str, object]) -> dict[str, str]:
    tags = properties.pop("other_tags", None)
    if isinstance(tags, str):
        tags = json.loads(tags)
    if isinstance(tags, dict):
        properties.update(tags)
    return {
        key.replace(":", "_"): str(value).strip()
        for key, value in properties.items()
        if value is not None and str(value).strip()
    }


def _address(fields: dict[str, str]) -> str:
    if fields.get("addr_full"):
        return fields["addr_full"]
    number = fields.get("addr_housenumber")
    street = fields.get("addr_street")
    if number and street:
        return f"{number} {street}"
    # A street is useful context for a named POI, but not an identity for every
    # unnamed building on that street.
    if fields.get("name") or fields.get("name_en"):
        return street or ""
    return ""


def _is_unnamed_settlement(fields: dict[str, str], name: str) -> bool:
    if fields.get("landuse") != "residential" and "place" not in fields:
        return False
    normalized = normalize_place(name)
    # Mapping campaign hashtags and generic polygon labels aren't place names.
    return name.startswith("#") or len(normalized) < 2 or normalized in _GENERIC_RESIDENTIAL_NAMES


def _osm_kind(fields: dict[str, str], name: str) -> str:
    kind = next((fields[key] for key in _KINDS if fields.get(key)), "place")
    # Some HOT records tag school names as tourist flats. Avoid asserting either
    # use without confirmation, while keeping the original searchable name.
    if kind == "apartment" and normalize_place(name).endswith((" school", " academy", " college")):
        return "place"
    return kind


def _representative_point(geometry: BaseGeometry) -> Point:
    if isinstance(geometry, Point):
        return geometry
    if geometry.geom_type in {"LineString", "MultiLineString"}:
        return geometry.interpolate(0.5, normalized=True)
    return geometry.representative_point()


def _osm_id(fields: dict[str, str], geometry_type: str) -> str:
    if "id" in fields:
        return fields["id"]
    if "osm_way_id" in fields:
        return "way/" + fields["osm_way_id"]
    identity = {"Point": "node", "LineString": "way"}.get(geometry_type, "relation")
    return f"{identity}/{fields['osm_id']}"


def _aliases(fields: dict[str, str], name: str) -> list[str]:
    keys = (
        "short_name",
        "alt_name",
        "loc_name",
        "official_name",
        "name_en",
        "name_ig",
        "name_yo",
        "name_ha",
    )
    return [
        alias.strip()
        for key in keys
        for alias in fields.get(key, "").split(";")
        if alias.strip() and alias.strip().casefold() != name.casefold()
    ]
