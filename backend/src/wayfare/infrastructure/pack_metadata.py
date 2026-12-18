"""Separate pack-local seed declarations from public City Pack metadata."""

from wayfare.infrastructure.orm_models import CorridorRecord

CORRIDOR_STOPS_KEY = "_intermediate_stop_slugs_by_corridor"


def public_pack_metadata(metadata: dict[str, object]) -> dict[str, object]:
    """Return public metadata without exposing the internal corridor index."""
    return {key: value for key, value in metadata.items() if not key.startswith("_")}


def declared_stop_slugs(metadata: dict[str, object], corridor: CorridorRecord) -> tuple[str, ...]:
    """Read ordered seed stops only while the seed path still applies."""
    declarations = metadata.get(CORRIDOR_STOPS_KEY)
    if corridor.verification_status == "community_traced" or not isinstance(declarations, dict):
        return ()
    slugs = declarations.get(corridor.slug)
    if not isinstance(slugs, list) or not all(isinstance(slug, str) for slug in slugs):
        return ()
    return tuple(slugs)
