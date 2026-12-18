"""Tests for multi-criteria A-to-B routing across Port Harcourt, Umuahia, and corridor."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from wayfare.domain.models import CorridorEdge, StopZoneNode, VehicleMode
from wayfare.domain.routing_edges import build_routing_adjacency
from wayfare.domain.routing_graph import find_itineraries, resolve_stop_candidates

_PACKS_DIR = Path(__file__).resolve().parents[3] / "packs"


def _load_all_pack_graph() -> tuple[list[StopZoneNode], list[CorridorEdge]]:
    stops: list[StopZoneNode] = []
    corridors: list[CorridorEdge] = []
    for pack_path in sorted(_PACKS_DIR.glob("*.json")):
        pack_payload = json.loads(pack_path.read_text(encoding="utf-8"))
        pack_id = str(pack_payload["pack_id"])
        for landmark in pack_payload["landmarks"]:
            stops.append(
                StopZoneNode(
                    slug=str(landmark["slug"]),
                    name=str(landmark["name"]),
                    aliases=tuple(str(alias) for alias in landmark["aliases"]),
                    latitude=float(landmark["latitude"]),
                    longitude=float(landmark["longitude"]),
                    boarding_hint=str(landmark["boarding_hint"]),
                    pack_id=pack_id,
                )
            )
        for edge in pack_payload["seed_corridors"]:
            corridors.append(
                CorridorEdge(
                    slug=str(edge["slug"]),
                    origin_slug=str(edge["origin_slug"]),
                    destination_slug=str(edge["destination_slug"]),
                    callout_label=str(edge["callout_label"]),
                    vehicle_modes=tuple(VehicleMode(slug) for slug in edge["vehicle_modes"]),
                    fare_min=int(edge["off_peak_fare_min"]),
                    fare_max=int(edge["peak_fare_max"]),
                    estimated_minutes=int(edge["estimated_minutes"]),
                    headway_minutes=int(edge["headway_minutes"]),
                    coordinates=tuple((lon, lat) for lon, lat in edge["coordinates"]),
                    intermediate_stop_slugs=tuple(edge["intermediate_stop_slugs"]),
                )
            )
    return stops, corridors


@pytest.mark.parametrize(
    ("declared", "latitude", "status", "expected"),
    [
        (("first", "second"), 5.00022, "seeded", ["first", "second", "end"]),
        (("second",), 5.0, "verified", ["second", "end"]),
        ((), 5.0, "seeded", ["end"]),
        (("first", "second"), 5.00023, "seeded", ["end"]),
        (("second", "first"), 5.0, "seeded", ["end"]),
        (("first", "missing"), 5.0, "seeded", ["end"]),
        (("first", "same-vertex"), 5.0, "seeded", ["end"]),
        (("first", "second"), 5.0, "community_traced", ["end"]),
    ],
)
def test_should_only_serve_declared_stops_at_distinct_ordered_interior_vertices(
    declared: tuple[str, ...], latitude: float, status: str, expected: list[str]
) -> None:
    stop_positions = {
        "start": (7.0, 5.0),
        "first": (7.01, latitude),
        "same-vertex": (7.01, 5.0),
        "second": (7.02, 5.0),
        "end": (7.03, 5.0),
    }
    stops = {
        slug: StopZoneNode(slug, slug, (), lat, lon, "Board here", "city")
        for slug, (lon, lat) in stop_positions.items()
    }
    corridor = CorridorEdge(
        slug="sw-express",
        origin_slug="start",
        destination_slug="end",
        callout_label="Express",
        vehicle_modes=(VehicleMode.BUS,),
        fare_min=300,
        fare_max=600,
        estimated_minutes=30,
        headway_minutes=10,
        coordinates=((7.0, 5.0), (7.01, 5.0), (7.02, 5.0), (7.03, 5.0)),
        verification_status=status,
        intermediate_stop_slugs=declared,
    )

    graph = build_routing_adjacency(stops, [corridor], max_walk_meters=0)

    assert [edge.destination_slug for edge in graph["start"]] == expected
    assert not graph["same-vertex"]
    assert graph["start"][-1].fare_max == 600
    assert graph["start"][-1].is_community_traced == (status == "community_traced")


def test_should_keep_reported_fare_and_callout_when_second_ride_is_unpriced() -> None:
    stops, corridors = _load_all_pack_graph()
    priced = [
        replace(route, fare_min=250, fare_max=350, callout_label="Rumuokoro")
        if route.slug == "ph-choba-rumuokoro"
        else route
        for route in corridors
    ]

    (trip,) = find_itineraries(stops, priced, "uniport", "mile 1")

    assert trip.strategy_label == "Connecting route"
    assert trip.transfer_count == 1
    assert trip.has_unpriced_legs
    assert (trip.total_fare_min, trip.total_fare_max) == (250, 350)
    first, second = trip.legs
    assert first.callout_label == "Rumuokoro"
    assert first.destination_name == second.origin_name == "Rumuokoro Junction"
    assert second.corridor_slug == "ph-rumuokoro-mile1"
    assert second.fare_max == 0


def test_should_show_change_at_isi_gate_when_routing_world_bank_to_umudike() -> None:
    stops, corridors = _load_all_pack_graph()

    (trip,) = find_itineraries(stops, corridors, "world bank", "mouau")

    assert trip.strategy_label == "Connecting route"
    assert trip.transfer_count == 1
    first, second = trip.legs
    assert first.corridor_slug == "um-worldbank-isigate"
    assert first.destination_name == second.origin_name == "Isi Gate Central Hub"
    assert second.corridor_slug == "um-isigate-umudike"


def test_should_distinguish_estimates_and_walking_from_declared_rides() -> None:
    stops, corridors = _load_all_pack_graph()
    (connection,) = find_itineraries(stops, corridors, "FMC Umuahia", "Okpara Square")
    (subsegment,) = find_itineraries(stops, corridors, "Isi Gate", "Low Cost")
    (walk,) = find_itineraries(stops, [], "Isi Gate", "Okpara Square")

    assert connection.strategy_label == "Connecting route"
    assert connection.transfer_count == 0
    assert [leg.leg_kind for leg in connection.legs] == ["transit", "walk_transfer"]
    assert subsegment.strategy_label == walk.strategy_label == "Estimated route"
    assert subsegment.legs[0].is_inferred
    assert walk.legs[0].vehicle_modes == ("walk",)
    assert not walk.has_unpriced_legs


def test_should_route_cross_state_from_port_harcourt_to_umuahia() -> None:
    # Arrange
    stops, corridors = _load_all_pack_graph()

    # Act
    itineraries = find_itineraries(stops, corridors, "waterlines", "isi gate")

    # Assert
    assert itineraries
    intercity = itineraries[0]
    assert intercity.total_fare_min == 0
    assert intercity.total_fare_max == 0
    assert intercity.legs[0].origin_name == "Waterlines Junction"
    assert intercity.legs[-1].destination_name == "Isi Gate Central Hub"


def test_should_route_nationwide_with_direct_first_and_clean_disambiguation() -> None:
    # Arrange
    stops, corridors = _load_all_pack_graph()

    # Act
    lagos_urban = find_itineraries(stops, corridors, "oshodi", "ajah")
    abuja_urban = find_itineraries(stops, corridors, "berger abuja", "gwagwalada")
    interstate = find_itineraries(stops, corridors, "oshodi", "berger abuja")
    lagos_to_ph = find_itineraries(stops, corridors, "oshodi", "waterlines")
    far_north = find_itineraries(stops, corridors, "sabon gari kano", "maiduguri-kano-park")

    # Assert
    assert abuja_urban[0].strategy_label == "Direct"
    assert abuja_urban[0].transfer_count == 0
    assert lagos_urban[0].transfer_count == 1
    assert lagos_urban[0].legs[-1].destination_name == "Ajah Roundabout (Lagos)"
    assert interstate[0].transfer_count == 4
    assert interstate[0].legs[-1].is_inferred
    assert lagos_to_ph[0].transfer_count == 6
    assert lagos_to_ph[0].legs[-1].destination_name == "Waterlines Junction"
    assert far_north[0].transfer_count == 3


@pytest.mark.parametrize(
    "query", ["Lagos", "Abuja", "Port Harcourt", "Lekki", "Oshod", "lagos oshodi"]
)
def test_should_reject_removed_city_aliases_partial_names_and_rewritten_slugs(query: str) -> None:
    stops, corridors = _load_all_pack_graph()

    assert resolve_stop_candidates(stops, query, limit=1) == []
    assert find_itineraries(stops, corridors, query, "waterlines") == []
    assert find_itineraries(stops, corridors, "oshodi", query) == []


def test_should_reject_ambiguous_names_and_aliases_before_route_optimization() -> None:
    stops, corridors = _load_all_pack_graph()
    original = next(stop for stop in stops if stop.slug == "lagos-oshodi")
    duplicate = replace(original, slug="other-interchange", latitude=8.0)
    stops.append(duplicate)

    for query in (original.name, "oshodi"):
        assert resolve_stop_candidates(stops, query, limit=1) == []
        assert find_itineraries(stops, corridors, query, "ajah") == []
        assert find_itineraries(stops, corridors, "ajah", query) == []
    assert resolve_stop_candidates(stops, original.slug) == [original]
    assert find_itineraries(stops, corridors, original.slug, "ajah")


def test_should_prefer_unique_normalized_name_over_another_stops_alias() -> None:
    stops, _ = _load_all_pack_graph()
    original = next(stop for stop in stops if stop.slug == "lagos-oshodi")
    named = replace(original, slug="other-interchange", name="Oshodi Terminal", aliases=())

    assert resolve_stop_candidates([original, named], "  OSHODI / terminal ") == [named]
    assert resolve_stop_candidates([original, named], "oshodi") == [original]
    assert resolve_stop_candidates(stops, "water lines")[0].slug == "waterlines"


def test_should_not_reference_return_geometry_when_only_a_reverse_estimate_exists() -> None:
    stops, corridors = _load_all_pack_graph()
    inbound = next(route for route in corridors if route.slug == "ph-choba-rumuokoro")

    estimated = find_itineraries(stops, [inbound], "rumuokoro", "choba-uniport")
    declared = find_itineraries(stops, [inbound], "choba-uniport", "rumuokoro")

    assert estimated[0].strategy_label == "Estimated route"
    assert estimated[0].legs[0].is_inferred
    assert estimated[0].legs[0].corridor_slug is None
    assert declared[0].strategy_label == "Direct"
    assert not declared[0].legs[0].is_inferred
    assert declared[0].legs[0].corridor_slug == inbound.slug


def test_should_prioritize_community_traced_detour_over_shorter_unedited_subsegments() -> None:
    # Arrange: add a community-traced detour for Rumuokoro -> Waterlines that is longer than
    # the unedited trunk sub-segments passing through Rumuokoro and Waterlines.
    stops, corridors = _load_all_pack_graph()
    detour_edge = CorridorEdge(
        slug="user-rumuokoro-to-waterlines-detour",
        origin_slug="rumuokoro",
        destination_slug="waterlines",
        callout_label="Waterlines via Ada George",
        vehicle_modes=(VehicleMode.BUS,),
        fare_min=300,
        fare_max=400,
        estimated_minutes=22,
        headway_minutes=8,
        coordinates=(
            (6.9985, 4.86705),
            (6.9780, 4.8560),
            (6.9765, 4.8320),
            (7.00996, 4.81553),
        ),
        verification_status="community_traced",
    )
    updated_corridors = [
        corridor
        for corridor in corridors
        if not (corridor.origin_slug == "rumuokoro" and corridor.destination_slug == "waterlines")
    ]
    # Place the community-traced detour FIRST so later shorter sub-segments try to overwrite it
    corridors_with_detour = [detour_edge, *updated_corridors]

    # Act
    itineraries = find_itineraries(
        stops, corridors_with_detour, "Rumuokoro Junction", "Waterlines Junction"
    )

    # Assert
    assert itineraries
    primary_leg = itineraries[0].legs[0]
    assert primary_leg.corridor_slug == "user-rumuokoro-to-waterlines-detour"
