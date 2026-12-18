"""Integration tests for transit routing, custom-stop edits, driver callouts, and Q&A."""

from __future__ import annotations

import httpx
from fastapi import FastAPI

from tests.integration.signing_helper import (
    DeviceSignerIdentity,
    register_test_device,
    signed_request,
)


async def test_should_expose_umuahia_transfers_and_inferred_legs_in_search(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    api_client, _, _ = runtime_bundle
    connection = await api_client.get(
        "/api/v1/routes/search", params={"origin": "World Bank", "destination": "MOUAU"}
    )
    estimate = await api_client.get(
        "/api/v1/routes/search", params={"origin": "Isi Gate", "destination": "Low Cost"}
    )

    assert connection.status_code == estimate.status_code == 200
    (trip,) = connection.json()["itineraries"]
    assert trip["strategy_label"] == "Connecting route"
    assert trip["transfer_count"] == 1
    assert trip["has_unpriced_legs"] is True
    first, second = trip["legs"]
    assert first["destination_name"] == second["origin_name"] == "Isi Gate Central Hub"
    (subsegment,) = estimate.json()["itineraries"]
    assert subsegment["strategy_label"] == "Estimated route"
    assert subsegment["legs"][0]["is_inferred"] is True


async def test_should_reject_self_reply_expose_mine_and_sync_custom_stop_question_fare(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, _, _ = runtime_bundle
    asker = await register_test_device(api_client, "https://push.example.test/active/mbiama-asker")
    helper = await register_test_device(
        api_client, "https://push.example.test/active/mbiama-helper"
    )
    ask_resp = await signed_request(
        api_client,
        asker,
        "POST",
        "/api/v1/questions",
        {
            "pack_id": "ng-nationwide",
            "origin_label": "Mbiama",
            "destination_label": "Obiokwu",
            "origin_latitude": 5.0604,
            "origin_longitude": 6.4539,
            "destination_latitude": 5.4210,
            "destination_longitude": 6.9520,
            "target_zone_slugs": [],
        },
    )
    question_id = ask_resp.json()["question_id"]

    # Act
    mine_resp = await signed_request(api_client, asker, "GET", "/api/v1/questions/mine", None)
    self_reply = await signed_request(
        api_client,
        asker,
        "POST",
        f"/api/v1/questions/{question_id}/reply",
        {"fare_amount": 3000, "vehicle_mode": "bus", "condition": "normal"},
    )
    helper_reply = await signed_request(
        api_client,
        helper,
        "POST",
        f"/api/v1/questions/{question_id}/reply",
        {"fare_amount": 2800, "vehicle_mode": "minibus", "condition": "normal"},
    )
    search_resp = await api_client.get(
        "/api/v1/routes/search",
        params={"origin": "Mbiama", "destination": "Obiokwu"},
    )

    # Assert
    assert ask_resp.status_code == 201
    assert ask_resp.json()["asker_device_id"] == asker.device_id
    assert mine_resp.status_code == 200
    assert mine_resp.json()["question_id"] == question_id
    assert mine_resp.json()["asker_device_id"] == asker.device_id
    assert self_reply.status_code == 403
    assert self_reply.json()["error"]["code"] == "SELF_REPLY_FORBIDDEN"
    assert helper_reply.status_code == 201
    assert helper_reply.json()["analysis"]["median_fare"] == 2800
    itineraries = search_resp.json()["itineraries"]
    assert len(itineraries) >= 1
    assert itineraries[0]["strategy_label"] == "Direct"
    assert itineraries[0]["transfer_count"] == 0
    assert itineraries[0]["total_fare_max"] >= 2800


async def test_should_keep_cached_fares_and_replies_on_the_selected_same_name_pin(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    api_client, _, _ = runtime_bundle
    asker = await register_test_device(api_client, "https://push.example.test/active/pin-asker")
    helper = await register_test_device(api_client, "https://push.example.test/active/pin-helper")
    first_slug = await _report_pinned_trip(api_client, asker, 6.74, 500)
    second_slug = await _report_pinned_trip(api_client, asker, 6.76, 1500)
    assert first_slug != second_slug

    question = await signed_request(
        api_client,
        asker,
        "POST",
        "/api/v1/questions",
        {"pack_id": "ng-nationwide", **_pinned_endpoints(6.76)},
    )
    assert question.status_code == 201
    assert question.json()["analysis"] is None
    assert question.json()["cached_summary"]["sample_count"] == 1
    assert question.json()["cached_summary"]["median_fare"] == 1500
    reply = await signed_request(
        api_client,
        helper,
        "POST",
        f"/api/v1/questions/{question.json()['question_id']}/reply",
        {"fare_amount": 1700, "vehicle_mode": "bus"},
    )
    assert reply.status_code == 201
    bundle = await api_client.get("/api/v1/packs/ng-nationwide/bundle")
    fares = {route["slug"]: route["peak_fare_min"] for route in bundle.json()["corridors"]}
    assert fares[first_slug] == 500
    assert fares[second_slug] == 1700


async def test_should_persist_custom_stop_trace_edit_and_optional_driver_callout(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, _, _ = runtime_bundle
    editor = await register_test_device(api_client, "https://push.example.test/active/custom-edit")

    # Act: trace-edit on two unseeded towns creates dynamic stops + community_traced corridor
    trace_resp = await signed_request(
        api_client,
        editor,
        "POST",
        "/api/v1/routes/trace-edit",
        {
            "corridor_slug": None,
            "origin_label": "Ahoada Market",
            "destination_label": "Omoku Park",
            "origin_coords": [6.6490, 5.0830],
            "destination_coords": [6.6565, 5.3435],
            "waypoints": [[6.6510, 5.1820], [6.6540, 5.2680]],
            "snap_to_roads": False,
        },
    )
    trip_resp = await signed_request(
        api_client,
        editor,
        "POST",
        "/api/v1/trips",
        {
            "origin_label": "Ahoada Market",
            "destination_label": "Omoku Park",
            "vehicle_mode": "minibus",
            "fare_amount": 1500,
            "driver_callout": "Drop at Omoku Roundabout",
            "origin_latitude": 5.0830,
            "origin_longitude": 6.6490,
            "destination_latitude": 5.3435,
            "destination_longitude": 6.6565,
        },
    )
    bundle_resp = await api_client.get("/api/v1/packs/ng-nationwide/bundle")
    route_resp = await api_client.get(
        "/api/v1/routes/search",
        params={"origin": "Ahoada Market", "destination": "Omoku Park"},
    )

    # Assert
    assert trace_resp.status_code == 200
    trace_body = trace_resp.json()
    assert trace_body["origin_slug"] == "user-stop-ahoada-market-5083000-6649000"
    assert trace_body["destination_slug"] == "user-stop-omoku-park-5343500-6656500"
    assert len(trace_body["coordinates"]) == 4
    assert trip_resp.status_code == 201
    nationwide_bundle = bundle_resp.json()
    saved_corridor = next(
        corr
        for corr in nationwide_bundle["corridors"]
        if corr["slug"] == trace_body["corridor_slug"]
    )
    assert saved_corridor["verification_status"] == "community_traced"
    assert saved_corridor["vehicle_modes"] == ["minibus"]
    assert saved_corridor["callout_label"] == "Drop at Omoku Roundabout"
    assert saved_corridor["peak_fare_max"] >= 1500
    primary_itinerary = route_resp.json()["itineraries"][0]
    assert len(route_resp.json()["itineraries"]) == 1
    assert primary_itinerary["transfer_count"] == 0
    assert primary_itinerary["legs"][0]["callout_label"] == "Drop at Omoku Roundabout"

    # The old corridor slug must not override a different same-name destination pin.
    relocate_resp = await signed_request(
        api_client,
        editor,
        "POST",
        "/api/v1/routes/trace-edit",
        {
            "corridor_slug": trace_body["corridor_slug"],
            "origin_label": "Ahoada Market",
            "destination_label": "Omoku Park",
            "origin_coords": [6.6490, 5.0830],
            "destination_coords": [6.6625, 5.3512],
            "waypoints": [],
            "snap_to_roads": False,
        },
    )
    assert relocate_resp.status_code == 200
    assert relocate_resp.json()["coordinates"][-1] == [6.6625, 5.3512]
    assert relocate_resp.json()["destination_slug"] == "user-stop-omoku-park-5351200-6662500"
    assert relocate_resp.json()["corridor_slug"] != trace_body["corridor_slug"]
    updated_pack = await api_client.get("/api/v1/packs/ng-nationwide/bundle")
    relocated = next(
        route
        for route in updated_pack.json()["corridors"]
        if route["slug"] == relocate_resp.json()["corridor_slug"]
    )
    assert relocated["vehicle_modes"] == []
    assert relocated["peak_fare_max"] == 0
    ambiguous = await api_client.get(
        "/api/v1/routes/search", params={"origin": "Ahoada Market", "destination": "Omoku Park"}
    )
    assert ambiguous.json()["itineraries"] == []
    original = await api_client.get(
        "/api/v1/routes/search",
        params={"origin": trace_body["origin_slug"], "destination": trace_body["destination_slug"]},
    )
    assert (
        original.json()["itineraries"][0]["legs"][0]["corridor_slug"] == trace_body["corridor_slug"]
    )


async def _report_pinned_trip(
    api_client: httpx.AsyncClient, device: DeviceSignerIdentity, longitude: float, fare: int
) -> str:
    trip = await signed_request(
        api_client,
        device,
        "POST",
        "/api/v1/trips",
        {"vehicle_mode": "bus", "fare_amount": fare, **_pinned_endpoints(longitude)},
    )
    assert trip.status_code == 201
    slug = trip.json()["matched_corridor_slug"]
    assert isinstance(slug, str) and len(slug) <= 96
    return slug


def _pinned_endpoints(longitude: float) -> dict[str, object]:
    return {
        "origin_label": "Community Market Interchange North Entrance Boarding Point",
        "origin_latitude": 5.08,
        "origin_longitude": 6.7,
        "destination_label": "Central Community Park Passenger Loading Bay East",
        "destination_latitude": 5.1,
        "destination_longitude": longitude,
    }
