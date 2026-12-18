"""Spatial joins and streaming validation using synthetic source records only."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from shapely import STRtree
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Point, Polygon, box, mapping
from shapely.geometry.base import BaseGeometry

from wayfare.domain.places import Place
from wayfare.infrastructure.place_sources import Boundaries, PlaceExtract, SourcePlace

_STATES = Boundaries(
    ("Akwa Ibom", "Federal Capital Territory"), STRtree([box(7, 4, 8, 5), box(8, 4, 9, 5)])
)
_POINT = Point(7.25, 4.75)
_MARKET = SourcePlace(
    id="market-7",
    name="New Market",
    aliases=["Old Square", "", "Old Square", "Market Gate"],
    kind="market",
    longitude=_POINT.x,
    latitude=_POINT.y,
    state="Reported elsewhere",
    locality="Creek Town",
    attribution="Town survey",
)


def test_should_prefer_containment_and_input_order_when_joining_boundaries(tmp_path: Path) -> None:
    districts = Boundaries(("North Ward",), STRtree([box(7, 4.5, 8, 5)]))
    records = [
        _MARKET,
        _MARKET.model_copy(update={"id": "border", "longitude": 8.0}),
        _MARKET.model_copy(update={"id": "capital", "longitude": 8.5}),
        _MARKET.model_copy(update={"id": "outside", "longitude": 9.01}),
        _MARKET.model_copy(update={"id": "punctuation", "name": "---"}),
    ]
    path = tmp_path / "survey.jsonl"
    path.write_text("\n".join(record.model_dump_json() for record in records))

    nationwide = PlaceExtract("overture", (path,), _STATES, districts)
    market, border, capital = nationwide.records()
    assert market.id == "overture:market-7"
    assert market.aliases == ("Old Square", "Market Gate")
    assert (market.state, market.district) == ("akwa-ibom", "North Ward")
    assert (market.locality, market.attribution) == ("Creek Town", "Town survey")
    assert (border.id, border.state) == ("overture:border", "akwa-ibom")
    assert (capital.id, capital.state, capital.district) == ("overture:capital", "fct", "")
    scoped = PlaceExtract("overture", (path,), _STATES, districts, state="fct")
    assert list(scoped.records()) == [capital]


def test_should_preserve_the_grid3_school_ward_identity_and_vintage(tmp_path: Path) -> None:
    identity = "4621765a-c0db-4120-818c-94ce02e797cf"
    labels = {"poi_type": "School", "globalid": identity, "wardname": "East Ward"}
    source = tmp_path / "schools.geojsonl"
    source.write_text(
        "\n".join(
            _feature(_POINT, name=name, **labels)
            for name in (None, "NA", "Primary School", "Hill School")
        )
    )
    districts = Boundaries(("North Council",), STRtree([box(7, 4.5, 8, 5)]))
    (school,) = PlaceExtract("grid3", (source,), _STATES, districts).records()
    assert (school.id, school.name, school.kind) == (f"grid3:{identity}", "Hill School", "school")
    assert (school.locality, school.district, school.state) == (
        "East Ward",
        "North Council",
        "akwa-ibom",
    )
    assert (school.longitude, school.latitude) == (7.25, 4.75)
    assert "2020" in school.attribution and "CC BY" in school.attribution


@pytest.mark.parametrize(
    "changes", [{"globalid": "bad"}, {"poi_type": "Market"}, {"editor": "name"}]
)
def test_should_reject_unexpected_grid3_properties(tmp_path: Path, changes: dict[str, str]) -> None:
    labels = {
        "poi_type": "School",
        "globalid": "4621765a-c0db-4120-818c-94ce02e797cf",
        "wardname": "East Ward",
        "name": "Hill School",
    }
    source = tmp_path / "schools.geojsonl"
    source.write_text(_feature(_POINT, **(labels | changes)))
    with pytest.raises(ValueError, match=r"Invalid grid3 record at .*schools.geojsonl:1$"):
        list(PlaceExtract("grid3", (source,), _STATES).records())


def test_should_fold_osm_tags_into_ordered_aliases_and_preserve_credit(tmp_path: Path) -> None:
    tags = {
        "short_name": "NM",
        "alt_name": " New MARKET ; Old Square; ;NM ",
        "name:ig": "Ahịa Ọhụrụ",
        "name:yo": "Ọjà Tuntun",
        "addr:housenumber": "12",
        "addr:street": "Palm Road",
        "addr:city": "Creek Town",
    }
    feature = _feature(
        _POINT, osm_id=42, name="New Market", amenity="marketplace", other_tags=json.dumps(tags)
    )
    (market,) = _osm_records(tmp_path, feature)
    assert market == Place(
        id="osm:node/42",
        name="New Market",
        aliases=("NM", "Old Square", "Ahịa Ọhụrụ", "Ọjà Tuntun"),
        kind="marketplace",
        latitude=4.75,
        longitude=7.25,
        state="akwa-ibom",
        locality="Creek Town",
        address="12 Palm Road",
        source="osm",
        attribution="© OpenStreetMap contributors",
    )


def test_should_use_length_midpoints_and_interior_points_for_osm_ways(tmp_path: Path) -> None:
    road = LineString([(7, 4), (7.25, 4), (7.25, 4.75)])
    trail = MultiLineString([[(7, 4), (7.25, 4)], [(7.25, 4.5), (8, 4.5)]])
    courtyard = Polygon(box(7, 4, 8, 5).exterior, [box(7.1, 4.1, 7.9, 4.9).exterior])
    islands = MultiPolygon([box(7, 4, 7.2, 4.2), box(7.7, 4.7, 8, 5)])
    street, path, hall, park = _osm_records(
        tmp_path,
        _feature(road, osm_id=1, name="Bend"),
        _feature(trail, id="relation/2", name="Trail"),
        _feature(courtyard, osm_way_id=3, name="Hall"),
        _feature(islands, osm_id=4, name="Park"),
    )
    assert (street.id, street.longitude, street.latitude) == ("osm:way/1", 7.25, 4.25)
    assert (path.id, path.longitude, path.latitude) == ("osm:relation/2", 7.5, 4.5)
    assert hall.id == "osm:way/3" and courtyard.contains(Point(hall.longitude, hall.latitude))
    assert park.id == "osm:relation/4" and islands.contains(Point(park.longitude, park.latitude))


def test_should_skip_unlocatable_features_and_fall_back_to_english_or_address(
    tmp_path: Path,
) -> None:
    school, house = _osm_records(
        tmp_path,
        _feature(_POINT, osm_id=1),
        _feature(None, name="No geometry"),
        _feature(Point(), name="Empty"),
        _feature(_POINT, osm_id=2, other_tags={"name:en": "School"}, adm2_name="East"),
        _feature(_POINT, osm_id=3, other_tags={"addr:full": "23 Hill Road"}),
    )
    assert (school.name, school.aliases, school.locality) == ("School", (), "")
    assert (house.name, house.address) == ("23 Hill Road", "")


def test_should_keep_named_settlements_without_campaign_tags_or_conflicting_lga_labels(
    tmp_path: Path,
) -> None:
    (village,) = _osm_records(
        tmp_path,
        _feature(_POINT, osm_id=1, name="Village", place="village"),
        _feature(_POINT, osm_id=2, name="Residential areas", landuse="residential"),
        _feature(_POINT, osm_id=3, name="#mapping2026", landuse="residential"),
        _feature(_POINT, osm_id=4, name="Hill Village", place="village", adm2_name="Old District"),
    )
    assert village.name == "Hill Village"
    assert village.locality == ""


def test_should_keep_streets_without_promoting_unnamed_buildings_or_conflicting_tags(
    tmp_path: Path,
) -> None:
    school, mall, lodging = _osm_records(
        tmp_path,
        _feature(_POINT, osm_id=1, name="Treasure Base School", tourism="apartment"),
        _feature(_POINT, osm_id=2, name="Abia Mall", shop="mall", addr_street="Uwalaka St"),
        _feature(_POINT, osm_id=3, addr_street="Uwalaka St"),
        _feature(_POINT, osm_id=4, name="School Road Apartments", tourism="apartment"),
    )
    assert (school.name, school.kind) == ("Treasure Base School", "place")
    assert (mall.name, mall.address) == ("Abia Mall", "Uwalaka St")
    assert lodging.kind == "apartment"


def test_should_report_source_and_line_when_osm_input_is_invalid(tmp_path: Path) -> None:
    valid = _feature(_POINT, osm_id=1, name="Valid")
    for invalid in (
        "{",
        "null",
        "[]",
        '{"type":"Feature","properties":null}',
        _feature(_POINT, name="Missing ID"),
        _feature(_POINT, osm_id=1, name="Broken tags", other_tags="{"),
        _feature(Point(7, 91), osm_id=1, name="Invalid latitude"),
    ):
        with pytest.raises(ValueError, match=r"Invalid osm record at .*places.geojsonl:2$"):
            _osm_records(tmp_path, valid, invalid)


@pytest.mark.parametrize(
    "invalid_fields",
    [{"attribution": "  "}, {"longitude": "7.1"}, {"latitude": None}, {"extra": 1}],
)
def test_should_reject_invalid_interchange_fields_before_filtering_by_state(
    tmp_path: Path, invalid_fields: dict[str, object]
) -> None:
    path = tmp_path / "survey.jsonl"
    path.write_text(json.dumps(_MARKET.model_dump() | invalid_fields))
    extract = PlaceExtract("community", (path,), _STATES, state="fct")
    with pytest.raises(ValueError, match=r"Invalid community record at .*survey.jsonl:1$"):
        list(extract.records())


def test_should_reject_oversized_records_before_parsing_json(tmp_path: Path) -> None:
    path = tmp_path / "large.jsonl"
    with path.open("wb") as stream:
        stream.truncate(16 * 1024 * 1024 + 1)
    with pytest.raises(ValueError, match=r"Oversized record: .*large.jsonl:1$"):
        list(PlaceExtract("community", (path,), _STATES).records())


@pytest.mark.parametrize(
    ("count", "country", "geometry", "reason"),
    [
        (36, "NGA", box(7, 4, 8, 5), "Expected 37"),
        (37, "GHA", box(7, 4, 8, 5), "Expected Nigerian ADM1"),
        (37, "NGA", _POINT, "Invalid polygon"),
        (37, "NGA", Polygon([(7, 4), (8, 5), (7, 5), (8, 4)]), "Invalid polygon"),
    ],
)
def test_should_reject_incomplete_or_invalid_boundaries(
    tmp_path: Path, count: int, country: str, geometry: BaseGeometry, reason: str
) -> None:
    feature = _feature(geometry, shapeGroup=country, shapeType="ADM1", shapeName="Region")
    path = tmp_path / "states.geojson"
    path.write_text(
        json.dumps({"type": "FeatureCollection", "features": [json.loads(feature)] * count})
    )
    with pytest.raises(ValueError, match=reason):
        Boundaries.load(path, "ADM1")


def _feature(geometry: BaseGeometry | None, **properties: object) -> str:
    return json.dumps(
        {
            "type": "Feature",
            "properties": properties,
            "geometry": mapping(geometry) if geometry is not None else None,
        }
    )


def _osm_records(tmp_path: Path, *features: str) -> list[Place]:
    path = tmp_path / "places.geojsonl"
    path.write_text("".join(f"\x1e{feature}\n" for feature in features))
    return list(PlaceExtract("osm", (path,), _STATES).records())
