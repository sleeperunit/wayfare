"""Nigeria-only normalization for the pinned Overture Places release (schema 2.1.0)."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import TypedDict

RELEASE = "2026-12-16.0"
# A padded WGS84 guard, not a country polygon. An NG address is also mandatory.
NIGERIA = (2.65, 4.2, 14.7, 13.95)
_CDLA = "CDLA-Permissive-2.0"
_APACHE = "Apache-2.0"
# https://docs.overturemaps.org/attribution/#places and /guides/places/ for this release.
_LICENSES = {
    "Meta": _CDLA,
    "Microsoft": _CDLA,
    "PinMeTo": _CDLA,
    "Krick": _CDLA,
    "RenderSEO": _CDLA,
    "DAC": _CDLA,
    "BrightQuery": _CDLA,
    "Birdeye": _CDLA,
    "Uberall": _CDLA,
    "OpenTravel": _CDLA,
    "AllThePlaces": "CC0-1.0",
    "Foursquare": _APACHE,
    "Overture": _CDLA,
    "Overture-signals": _CDLA,
}
_AUXILIARY = {"Overture", "Overture-signals"}
_PROVIDERS = {name.casefold(): name for name in _LICENSES}
_FOURSQUARE_NOTICE = (
    "Copyright 2024 Foursquare Labs, Inc. All rights reserved. "
    "Transformed to the Overture schema (2026-03-18)."
)


@dataclass(frozen=True, slots=True)
class PlacePolicy:
    """Operator choices; missing confidence and unreviewed sources never qualify."""

    min_confidence: float = 0.6
    include_apache: bool = False

    def __post_init__(self) -> None:
        if not 0 < self.min_confidence <= 1:
            raise ValueError("min-confidence must be greater than 0 and at most 1")


class Place(TypedDict):
    """Directory interchange fields, before source prefixing and state assignment."""

    id: str
    name: str
    aliases: list[str]
    kind: str
    latitude: float
    longitude: float
    state: str
    locality: str
    address: str
    attribution: str


def normalize_place(feature: object, policy: PlacePolicy) -> Place | None:
    """Return an eligible GeoJSON point or None for incomplete or excluded features."""
    if not isinstance(feature, dict) or feature.get("type") != "Feature":
        return None
    fields = _mapping(feature.get("properties"))
    coordinates = _point(feature.get("geometry"))
    if coordinates is None or not _eligible(fields, policy):
        return None
    source_id = _text(fields.get("id", feature.get("id")))
    names = _structure(fields, "names")
    name = _text(names.get("primary"))
    address = _nigerian_address(fields.get("addresses"))
    credit = _attribution(fields.get("sources"), policy)
    if not source_id or not name or address is None or not credit:
        return None
    kind = _text(_structure(fields, "taxonomy").get("primary"))
    longitude, latitude = coordinates
    return Place(
        id=source_id,
        name=name,
        aliases=_aliases(name, names),
        kind=kind or _text(fields.get("basic_category")) or "place",
        latitude=latitude,
        longitude=longitude,
        state="",
        locality=_text(address.get("locality")),
        address=_text(address.get("freeform")),
        attribution=credit,
    )


def _mapping(value: object) -> dict[str, object]:
    return value if isinstance(value, dict) else {}


def _point(geometry: object) -> tuple[float, float] | None:
    point = _mapping(geometry)
    coordinates = point.get("coordinates")
    if point.get("type") != "Point" or not isinstance(coordinates, list) or len(coordinates) != 2:
        return None
    longitude, latitude = coordinates
    west, south, east, north = NIGERIA
    if not _in_range(longitude, west, east) or not _in_range(latitude, south, north):
        return None
    return float(longitude), float(latitude)


def _in_range(value: object, lower: float, upper: float) -> bool:
    return (
        isinstance(value, int | float) and not isinstance(value, bool) and lower <= value <= upper
    )


def _eligible(fields: dict[str, object], policy: PlacePolicy) -> bool:
    status = fields.get("operating_status")
    if status is not None and _text(status).casefold() != "open":
        return False
    return _in_range(fields.get("confidence"), policy.min_confidence, 1)


def _text(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def _structure(fields: dict[str, object], key: str) -> dict[str, object]:
    # GDAL flattens Parquet structs to dotted keys; native GeoJSON preserves them.
    if key in fields:
        return _mapping(_nested(fields[key]))
    prefix = key + "."
    return {
        field[len(prefix) :]: value for field, value in fields.items() if field.startswith(prefix)
    }


def _nested(value: object) -> object:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return None
    return value


def _sequence(value: object) -> list[object]:
    decoded = _nested(value)
    return decoded if isinstance(decoded, list) else []


def _nigerian_address(value: object) -> dict[str, object] | None:
    for entry in _sequence(value):
        address = _mapping(entry)
        if _text(address.get("country")).upper() == "NG":
            return address
    return None


def _attribution(value: object, policy: PlacePolicy) -> str:
    providers: set[str] = set()
    for entry in _sequence(value):
        source = _mapping(entry)
        dataset = _text(source.get("dataset") or source.get("provider")).casefold()
        provider = _PROVIDERS.get(dataset)
        if provider is None or not _licensed(source, provider, policy):
            return ""
        providers.add(provider)
    # Overture's confidence and status signals do not establish the POI's origin.
    if not providers - _AUXILIARY:
        return ""
    heading = f"Overture Maps Foundation Places {RELEASE} (normalized)"
    credits = [f"{name} [{_LICENSES[name]}]" for name in sorted(providers)]
    credit = "; ".join([heading, *credits])
    if "Foursquare" in providers:
        credit += "; " + _FOURSQUARE_NOTICE
    return credit


def _licensed(source: dict[str, object], provider: str, policy: PlacePolicy) -> bool:
    license_id = _LICENSES[provider]
    if license_id == _APACHE and not policy.include_apache:
        return False
    label = source.get("provider")
    expected = "overture" if provider in _AUXILIARY else provider.casefold()
    if label is not None and _text(label).casefold() != expected:
        return False
    return source.get("license") in (None, license_id)


def _aliases(name: str, names: dict[str, object]) -> list[str]:
    common = _mapping(_nested(names.get("common")))
    rules = [_mapping(rule).get("value") for rule in _sequence(names.get("rules"))]
    seen = {name.casefold()}
    aliases = []
    for value in [*common.values(), *rules]:
        alias = _text(value)
        if alias and alias.casefold() not in seen:
            aliases.append(alias)
            seen.add(alias.casefold())
    return aliases
