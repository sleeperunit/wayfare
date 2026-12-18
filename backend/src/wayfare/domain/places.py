"""Directory normalization and ranking shared across place sources."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass

from wayfare.domain.exceptions import WayfareDomainError
from wayfare.domain.geometry_utils import haversine_meters
from wayfare.domain.models import CoordinatePair

_SEPARATORS = re.compile(r"[^a-z0-9]+")
_DUPLICATE_RADIUS_METERS = 75.0


@dataclass(frozen=True, slots=True)
class Place:
    """Public place fields, excluding internal index keys and geometry."""

    id: str
    name: str
    aliases: tuple[str, ...]
    kind: str
    latitude: float
    longitude: float
    state: str
    locality: str
    address: str
    source: str
    attribution: str
    district: str = ""
    needs_pin_check: bool = False


@dataclass(frozen=True, slots=True)
class PlaceSearch:
    """A normalized query with optional preferences, not hard geographic filters."""

    query: str
    state: str | None
    origin: CoordinatePair | None
    limit: int


@dataclass(frozen=True, slots=True)
class PlaceMatch:
    """Candidate with precomputed name key and fallback spelling similarity."""

    place: Place
    normalized_name: str
    similarity: float


@dataclass(frozen=True, slots=True)
class DirectoryCursor:
    """Exclusive lower bound within one state's immutable snapshot."""

    version: int
    state: str
    last_id: str


class StaleDirectoryError(WayfareDomainError):
    """The requested keyset belongs to an earlier directory snapshot."""

    error_code = "STALE_DIRECTORY_CURSOR"
    http_status = 409


def normalize_place(text: str) -> str:
    """Normalize a directory field or query using the same folding as the local stop search.

    Args:
        text: Original place name, alias, search document or user input.

    Returns:
        Lowercase ASCII letters and digits with single spaces between tokens.
    """
    if not text.isascii():
        decomposed = unicodedata.normalize("NFD", text)
        text = "".join(
            char for char in decomposed if not unicodedata.category(char).startswith("M")
        )
    return _SEPARATORS.sub(" ", text.lower()).strip()


def rank_places(matches: Iterable[PlaceMatch], search: PlaceSearch) -> list[Place]:
    """Rank bounded candidates, collapsing only namesakes near a retained result.

    Args:
        matches: Indexed candidates, including a score for typo matches.
        search: Normalized terms, preferences and maximum result count.

    Returns:
        Distinct suggestions in descending relevance order.
    """
    selected: list[Place] = []
    by_name: dict[str, list[Place]] = {}
    for match in sorted(matches, key=lambda candidate: _rank_key(candidate, search)):
        namesakes = by_name.setdefault(match.normalized_name, [])
        if any(_nearby(match.place, retained) for retained in namesakes):
            continue
        namesakes.append(match.place)
        selected.append(match.place)
        if len(selected) == search.limit:
            break
    return selected


def _rank_key(
    match: PlaceMatch, search: PlaceSearch
) -> tuple[int, float, bool, bool, float, str, bool, str]:
    place = match.place
    distance = 0.0
    if search.origin is not None:
        longitude, latitude = search.origin
        distance = haversine_meters(latitude, longitude, place.latitude, place.longitude)
    return (
        -_name_score(match, search.query),
        -match.similarity,
        place.state != search.state,
        place.needs_pin_check,
        distance,
        match.normalized_name,
        place.source == "grid3",
        place.id,
    )


def _name_score(match: PlaceMatch, query: str) -> int:
    if query == match.normalized_name:
        return 5
    names = (match.normalized_name, *(normalize_place(alias) for alias in match.place.aliases))
    if query in names:
        return 4
    if any(name.startswith(query) for name in names):
        return 3
    if any(query in name for name in names):
        return 2
    return int(any(term in name for term in query.split() for name in names))


def _nearby(place: Place, retained: Place) -> bool:
    distance = haversine_meters(
        place.latitude, place.longitude, retained.latitude, retained.longitude
    )
    return distance <= _DUPLICATE_RADIUS_METERS
