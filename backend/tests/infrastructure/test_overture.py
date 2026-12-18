"""Source policy and directory contract, independent of storage or GIS tooling."""

from __future__ import annotations

import json
import math

import pytest

from wayfare.infrastructure.overture import NIGERIA, RELEASE, PlacePolicy, normalize_place

_POLICY = PlacePolicy()


def test_should_normalize_native_places_without_prefixing_or_guessing_state() -> None:
    feature = _feature(
        names={
            "primary": " Ọjà  Àgbà ",
            "common": {"yo": "ỌJÀ ÀGBÀ", "en": "Old Market"},
            "rules": [{"value": "old market"}, {"value": "Àgbà"}, {"value": None}],
        },
        addresses=[
            {"country": "BJ", "locality": "Porto-Novo"},
            {"country": "NG", "locality": " Lagos ", "freeform": " Market\nRoad", "region": "LA"},
        ],
        basic_category="shop",
        taxonomy={"primary": "market"},
        sources=[
            {"dataset": "meta", "license": None},
            {"dataset": "Overture", "license": "CDLA-Permissive-2.0", "provider": "overture"},
        ],
        confidence=0.6,
    )

    assert normalize_place(feature, _POLICY) == {
        "id": "08f-place",
        "name": "Ọjà Àgbà",
        "aliases": ["Old Market", "Àgbà"],
        "kind": "market",
        "latitude": 6.45,
        "longitude": 3.4,
        "state": "",
        "locality": "Lagos",
        "address": "Market Road",
        "attribution": f"Overture Maps Foundation Places {RELEASE} (normalized); "
        "Meta [CDLA-Permissive-2.0]; Overture [CDLA-Permissive-2.0]",
    }


def test_should_accept_flat_gdal_structs_and_json_string_fields() -> None:
    fields = {
        "names.primary": "West Gate",
        "names.common": '{"fr":"Porte Ouest"}',
        "names.rules": '[{"value":"Main Gate"}]',
        "taxonomy.primary": "landmark",
        "addresses": '[{"country":"ng"}]',
        "sources": json.dumps([{"dataset": "AllThePlaces", "license": "CC0-1.0"}]),
        "confidence": 1,
    }
    feature = {**_feature(), "id": "gers-id", "properties": fields}

    place = normalize_place(feature, _POLICY)

    assert place is not None
    assert place["id"] == "gers-id"
    assert place["aliases"] == ["Porte Ouest", "Main Gate"]
    assert place["kind"] == "landmark"
    assert place["locality"] == place["address"] == ""
    assert "AllThePlaces [CC0-1.0]" in place["attribution"]


@pytest.mark.parametrize(
    "fields",
    [
        {"id": "   "},
        {"names": {"primary": None}},
        {"addresses": None},
        {"addresses": [{"country": "CM"}]},
        {"addresses": [{"locality": "Lagos"}]},
        {"confidence": None},
        {"confidence": True},
        {"confidence": "0.95"},
        {"confidence": 0.5999},
        {"confidence": 1.1},
        {"confidence": math.nan},
        {"operating_status": "temporarily_closed"},
        {"operating_status": "permanently_closed"},
        {"operating_status": "closed"},
        {"sources": []},
        {"sources": [{"dataset": "Overture"}]},
        {"sources": [{"dataset": "meta", "provider": "foursquare"}]},
        {"sources": [{"dataset": "meta"}, {"dataset": "Overture", "license": "ODbL-1.0"}]},
        {"sources": [{"dataset": "meta"}, {"dataset": "unknown"}]},
        {"sources": [{"dataset": "meta", "license": "ODbL-1.0"}]},
        {"sources": [{"dataset": "Foursquare"}]},
        {"sources": [{"dataset": "meta"}, {"dataset": "Foursquare"}]},
    ],
)
def test_should_reject_ineligible_fields(fields: dict[str, object]) -> None:
    assert normalize_place(_feature(**fields), _POLICY) is None


def test_should_require_opt_in_and_credit_all_sources_for_apache_records() -> None:
    feature = _feature(sources=[{"dataset": "Foursquare"}, {"dataset": "Microsoft"}])
    place = normalize_place(feature, PlacePolicy(include_apache=True))

    assert place is not None
    assert "Foursquare [Apache-2.0]" in place["attribution"]
    assert "Copyright 2024 Foursquare Labs, Inc." in place["attribution"]
    assert "Microsoft [CDLA-Permissive-2.0]" in place["attribution"]


@pytest.mark.parametrize("threshold", [0, -0.1, 1.01, math.nan, math.inf])
def test_should_reject_unsafe_thresholds(threshold: float) -> None:
    with pytest.raises(ValueError, match="min-confidence"):
        PlacePolicy(min_confidence=threshold)


@pytest.mark.parametrize(
    "coordinates",
    [
        None,
        [],
        [3],
        [3, 6, 9],
        [math.inf, 6],
        [3, math.nan],
        ["3", 6],
        [2, 6],
        [15, 6],
        [4, 14],
        [4, 4],
    ],
)
def test_should_reject_unsafe_points_even_with_ng_address(coordinates: object) -> None:
    feature = {**_feature(), "geometry": {"type": "Point", "coordinates": coordinates}}
    assert normalize_place(feature, _POLICY) is None


def test_should_keep_inclusive_bounds_and_optional_status() -> None:
    west, south, east, north = NIGERIA
    for coordinates in ([west, south], [east, north]):
        feature = _feature(operating_status=None, basic_category="park")
        feature["geometry"] = {"type": "Point", "coordinates": coordinates}
        place = normalize_place(feature, _POLICY)
        assert place is not None and place["kind"] == "park"


def _feature(**fields: object) -> dict[str, object]:
    return {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [3.4, 6.45]},
        "properties": {
            "id": "08f-place",
            "names": {"primary": "Market"},
            "addresses": [{"country": "NG"}],
            "sources": [{"dataset": "meta"}],
            "confidence": 0.9,
            "operating_status": "open",
            **fields,
        },
    }
