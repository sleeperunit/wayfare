"""Integration tests for 1-leg direct routing, custom-stop edits, driver callouts, and Q&A."""

from __future__ import annotations

import httpx
from fastapi import FastAPI

from tests.integration.signing_helper import register_test_device, signed_request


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
    assert trace_body["origin_slug"] == "user-stop-ahoada-market"
    assert trace_body["destination_slug"] == "user-stop-omoku-park"
    assert len(trace_body["coordinates"]) == 4
    assert trip_resp.status_code == 201
    nationwide_bundle = bundle_resp.json()
    saved_corridor = next(
        corr
        for corr in nationwide_bundle["corridors"]
        if corr["slug"] == trace_body["corridor_slug"]
    )
    assert saved_corridor["verification_status"] == "community_traced"
    assert saved_corridor["callout_label"] == "Drop at Omoku Roundabout"
    assert saved_corridor["peak_fare_max"] >= 1500
    primary_itinerary = route_resp.json()["itineraries"][0]
    assert len(route_resp.json()["itineraries"]) == 1
    assert primary_itinerary["transfer_count"] == 0
    assert primary_itinerary["legs"][0]["callout_label"] == "Drop at Omoku Roundabout"

    # Relocate destination pin with zero intermediate waypoints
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
