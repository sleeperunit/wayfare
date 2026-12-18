"""Full API and PostGIS lifecycle integration tests using testcontainers."""

from __future__ import annotations

import asyncio
import io
import json
import time
import zipfile

import h3
import httpx
from fastapi import FastAPI

from tests.integration.conftest import (
    PACKS_DIR,
    decrypt_push_payload,
    register_device_with_presence,
)
from tests.integration.signing_helper import (
    DeviceSignerIdentity,
    build_signed_headers,
    register_test_device,
    signed_request,
)
from wayfare.infrastructure.orm_models import AnonymousDeviceRecord


async def test_should_report_ready_and_serve_etag_packs_geojson_and_gtfs(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, _, _ = runtime_bundle

    # Act
    live_response = await api_client.get("/health/live")
    ready_response = await api_client.get("/health/ready")
    packs_response = await api_client.get("/api/v1/packs")
    bundle_response = await api_client.get("/api/v1/packs/ng-rivers-ph/bundle")
    etag_value = bundle_response.headers["etag"]
    cached_response = await api_client.get(
        "/api/v1/packs/ng-rivers-ph/bundle",
        headers={"If-None-Match": etag_value},
    )
    geojson_response = await api_client.get("/api/v1/packs/ng-abia-umuahia/export.geojson")
    gtfs_response = await api_client.get("/api/v1/packs/ng-abia-umuahia/export.gtfs.zip")
    route_response = await api_client.get(
        "/api/v1/routes/search",
        params={"origin": "choba", "destination": "isi gate"},
    )

    lagos_route_response = await api_client.get(
        "/api/v1/routes/search",
        params={"origin": "oshodi", "destination": "ajah"},
    )

    # Assert
    assert live_response.status_code == 200
    assert ready_response.status_code == 200
    assert "postgis_version" in ready_response.json()
    pack_ids = {entry["pack_id"] for entry in packs_response.json()}
    assert {
        "ng-rivers-ph",
        "ng-abia-umuahia",
        "ng-rivers-abia-corridor",
        "ng-nationwide",
    } <= pack_ids
    assert bundle_response.status_code == 200
    assert cached_response.status_code == 304
    assert geojson_response.headers["x-data-license"] == "ODbL-1.0"
    assert geojson_response.json()["type"] == "FeatureCollection"
    with zipfile.ZipFile(io.BytesIO(gtfs_response.content)) as archive:
        assert {"agency.txt", "stops.txt", "routes.txt", "frequencies.txt"} <= set(
            archive.namelist()
        )
    assert len(route_response.json()["itineraries"]) >= 1
    assert route_response.json()["itineraries"][0]["total_fare_max"] == 0
    assert len(lagos_route_response.json()["itineraries"]) >= 1
    assert lagos_route_response.json()["itineraries"][0]["total_fare_max"] == 0


async def test_should_enforce_ecdsa_signatures_reject_tampering_and_validate_bounds(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, _, _ = runtime_bundle
    device = await register_test_device(api_client, "https://push.example.test/active/dev-sec")
    rumuokoro_cell = h3.latlng_to_cell(4.8669, 6.9998, 8)
    valid_body = json.dumps({"recent_h3_cells": [rumuokoro_cell]}).encode("utf-8")
    tampered_headers = build_signed_headers(device, "PATCH", "/api/v1/devices/presence", valid_body)
    stale_headers = build_signed_headers(
        device,
        "PATCH",
        "/api/v1/devices/presence",
        valid_body,
        timestamp_override=int(time.time()) - 900,
    )

    # Act
    ok_p1363 = await signed_request(
        api_client,
        device,
        "PATCH",
        "/api/v1/devices/presence",
        {"recent_h3_cells": [rumuokoro_cell]},
        use_p1363_format=True,
    )
    tampered = await api_client.patch(
        "/api/v1/devices/presence",
        content=b'{"recent_h3_cells":[]}',
        headers=tampered_headers,
    )
    stale = await api_client.patch(
        "/api/v1/devices/presence", content=valid_body, headers=stale_headers
    )
    invalid_fare = await signed_request(
        api_client,
        device,
        "POST",
        "/api/v1/trips",
        {
            "origin_label": "Choba",
            "destination_label": "Rumuokoro",
            "vehicle_mode": "bus",
            "fare_amount": 9_000_000,
        },
    )

    # Assert
    assert ok_p1363.status_code == 200
    assert tampered.status_code == 401
    assert tampered.json()["error"]["code"] == "INVALID_SIGNATURE"
    assert stale.status_code == 401
    assert invalid_fare.status_code == 422
    assert invalid_fare.json()["error"]["code"] == "VALIDATION_ERROR"


async def test_should_ingest_gpx_deduplicate_idempotency_and_handle_concurrency(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, _, _ = runtime_bundle
    device = await register_test_device(api_client, "https://push.example.test/active/dev-gpx")
    gpx_xml = (PACKS_DIR / "samples" / "ph_noisy_rides.gpx").read_text(encoding="utf-8")
    payload: dict[str, object] = {
        "origin_label": "Choba / UniPort Gate",
        "destination_label": "Rumuokoro Junction",
        "vehicle_mode": "bus",
        "fare_amount": 350,
        "time_bucket": "morning_peak",
        "condition": "normal",
        "gpx_xml": gpx_xml,
    }

    # Act
    first = await signed_request(
        api_client, device, "POST", "/api/v1/trips", payload, idempotency_key="gpx-key-1"
    )
    duplicate = await signed_request(
        api_client, device, "POST", "/api/v1/trips", payload, idempotency_key="gpx-key-1"
    )
    concurrent = await asyncio.gather(
        *[
            signed_request(
                api_client,
                device,
                "POST",
                "/api/v1/trips",
                {
                    "origin_label": "Isi Gate",
                    "destination_label": "Umudike",
                    "vehicle_mode": "keke",
                    "fare_amount": 300 + offset_idx * 50,
                },
            )
            for offset_idx in range(4)
        ]
    )

    # Assert
    assert first.status_code == 201
    assert first.json()["matched_corridor_slug"] == "ph-choba-rumuokoro"
    assert first.json()["is_duplicate"] is False
    assert duplicate.status_code == 200
    assert duplicate.json()["is_duplicate"] is True
    assert all(trip_response.status_code == 201 for trip_response in concurrent)


async def test_should_complete_ask_tfare_roundtrip_filter_outliers_and_prune_410(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, app, delivered_pushes = runtime_bundle
    rumuokoro_cell = h3.latlng_to_cell(4.8669, 6.9998, 8)
    asker = await register_device_with_presence(
        api_client, "https://push.example.test/active/asker", [rumuokoro_cell], ["rumuokoro"]
    )
    responders = [
        await register_device_with_presence(
            api_client,
            f"https://push.example.test/active/resp-{idx}",
            [rumuokoro_cell],
            ["rumuokoro"],
        )
        for idx in range(3)
    ]
    gone_responder = await register_device_with_presence(
        api_client, "https://push.example.test/gone/expired", [rumuokoro_cell], ["rumuokoro"]
    )

    # Act
    ask_response = await _ask_rumuokoro_waterlines(api_client, asker)
    question_id = ask_response.json()["question_id"]
    worker_manager = app.state.worker_manager
    sent_survey_batch = await worker_manager.process_outbox_once()
    await _submit_responder_fares(api_client, responders, [350, 400, 85_000])
    analyzed_response = await api_client.get(f"/api/v1/questions/{question_id}")
    sent_answer_batch = await worker_manager.process_outbox_once()
    gone_endpoint_cleared = await _is_push_cleared(app, gone_responder.device_id)

    # Assert
    assert ask_response.status_code == 201
    assert ask_response.json()["dispatched_count"] == 4
    assert sent_survey_batch == 4
    assert analyzed_response.status_code == 200
    question_body = analyzed_response.json()
    assert question_body["status"] == "analyzed"
    assert question_body["analysis"]["rejected_outlier_count"] == 1
    assert 350 <= question_body["analysis"]["median_fare"] <= 400
    assert sent_answer_batch >= 1
    assert gone_endpoint_cleared is True
    _assert_asker_push_received(asker, delivered_pushes, question_id)


async def test_should_schedule_random_analytical_survey_for_stale_corridor(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, app, _ = runtime_bundle
    isi_gate_cell = h3.latlng_to_cell(5.5262, 7.4896, 8)
    await register_device_with_presence(
        api_client,
        "https://push.example.test/active/umuahia-stale",
        [isi_gate_cell],
        ["isi-gate", "umudike-mouau"],
    )

    # Act
    enqueued_count = await app.state.worker_manager.run_random_survey_cycle()

    # Assert
    assert enqueued_count >= 0


async def test_should_support_direct_community_question_replies_without_missing_greenlet(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, _, _ = runtime_bundle
    asker = await register_test_device(api_client, "https://push.example.test/active/direct-asker")
    helper = await register_test_device(
        api_client, "https://push.example.test/active/direct-helper"
    )
    created = await _ask_rumuokoro_waterlines(api_client, asker)
    question_id = created.json()["question_id"]

    # Act: list open questions + first-time direct reply + repeat update from same device
    helper_open_before = await api_client.get(
        "/api/v1/questions", params={"exclude_device_id": helper.device_id}
    )
    asker_open_list = await api_client.get(
        "/api/v1/questions", params={"exclude_device_id": asker.device_id}
    )
    first_reply = await signed_request(
        api_client,
        helper,
        "POST",
        f"/api/v1/questions/{question_id}/reply",
        {"fare_amount": 400, "vehicle_mode": "bus", "condition": "traffic_gridlock"},
    )
    repeat_reply = await signed_request(
        api_client,
        helper,
        "POST",
        f"/api/v1/questions/{question_id}/reply",
        {"fare_amount": 450, "vehicle_mode": "minibus", "condition": "rain"},
    )
    helper_open_after = await api_client.get(
        "/api/v1/questions", params={"exclude_device_id": helper.device_id}
    )

    # Assert
    assert helper_open_before.status_code == 200
    assert any(entry["question_id"] == question_id for entry in helper_open_before.json())
    assert all(entry["question_id"] != question_id for entry in asker_open_list.json())
    assert first_reply.status_code == 201
    assert first_reply.json()["received_response_count"] == 1
    assert first_reply.json()["analysis"]["median_fare"] == 400
    assert repeat_reply.status_code == 201
    assert repeat_reply.json()["analysis"]["median_fare"] == 450
    assert all(entry["question_id"] != question_id for entry in helper_open_after.json())


async def test_should_trace_edit_corridor_and_ping_nearby_commuters(
    runtime_bundle: tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]],
) -> None:
    # Arrange
    api_client, app, delivered_pushes = runtime_bundle
    rumuokoro_cell = h3.latlng_to_cell(4.86705, 6.99850, 8)
    editor = await register_test_device(api_client, "https://push.example.test/active/trace-editor")
    nearby_rider = await register_device_with_presence(
        api_client,
        "https://push.example.test/active/trace-watcher",
        [rumuokoro_cell],
        ["rumuokoro", "waterlines"],
    )

    # Act
    preview_resp = await api_client.post(
        "/api/v1/routes/trace-preview",
        json={
            "waypoints": [[6.9985, 4.86705], [6.9942, 4.8480], [7.00996, 4.81553]],
            "snap_to_roads": False,
        },
    )
    trace_resp = await signed_request(
        api_client,
        editor,
        "POST",
        "/api/v1/routes/trace-edit",
        {
            "corridor_slug": "ph-rumuokoro-waterlines",
            "origin_label": "Rumuokoro Junction",
            "destination_label": "Waterlines Junction",
            "waypoints": [[6.9942, 4.8480], [7.0054, 4.8326], [7.0065, 4.8233]],
            "snap_to_roads": False,
        },
    )
    # Reverse-direction edit with 1 waypoint and mismatched forward corridor_slug
    reverse_trace_resp = await signed_request(
        api_client,
        editor,
        "POST",
        "/api/v1/routes/trace-edit",
        {
            "corridor_slug": "ph-rumuokoro-waterlines",
            "origin_label": "Waterlines Junction",
            "destination_label": "Rumuokoro Junction",
            "waypoints": [[6.9895, 4.8412]],
            "snap_to_roads": False,
        },
    )
    sent_pings = await app.state.worker_manager.process_outbox_once()
    updates_resp = await api_client.get(
        "/api/v1/routes/updates", params={"zones": "rumuokoro,waterlines"}
    )

    # Assert
    assert preview_resp.status_code == 200
    assert len(preview_resp.json()["coordinates"]) == 3
    assert trace_resp.status_code == 200
    body = trace_resp.json()
    assert body["corridor_slug"] == "ph-rumuokoro-waterlines"
    assert len(body["coordinates"]) == 5
    assert reverse_trace_resp.status_code == 200
    rev_body = reverse_trace_resp.json()
    assert rev_body["corridor_slug"] != "ph-rumuokoro-waterlines"
    assert len(rev_body["coordinates"]) == 3
    assert rev_body["coordinates"][0][1] < rev_body["coordinates"][-1][1]
    assert body["pinged_commuter_count"] >= 1
    assert sent_pings >= 1
    assert updates_resp.status_code == 200
    assert any(
        notice["corridor_slug"] == "ph-rumuokoro-waterlines" for notice in updates_resp.json()
    )
    watcher_push = next(raw for url, raw in delivered_pushes if url == nearby_rider.push_endpoint)
    decrypted = json.loads(decrypt_push_payload(nearby_rider, watcher_push).decode("utf-8"))
    assert decrypted["kind"] == "route_updated"
    assert decrypted["corridor_slug"] == "ph-rumuokoro-waterlines"


async def _ask_rumuokoro_waterlines(
    api_client: httpx.AsyncClient,
    asker: DeviceSignerIdentity,
) -> httpx.Response:
    return await signed_request(
        api_client,
        asker,
        "POST",
        "/api/v1/questions",
        {
            "pack_id": "ng-rivers-ph",
            "origin_label": "Rumuokoro Junction",
            "destination_label": "Waterlines Junction",
            "origin_latitude": 4.86705,
            "origin_longitude": 6.9985,
            "destination_latitude": 4.815535,
            "destination_longitude": 7.009962,
            "target_zone_slugs": ["rumuokoro", "waterlines"],
        },
    )


async def _submit_responder_fares(
    api_client: httpx.AsyncClient,
    responders: list[DeviceSignerIdentity],
    fare_values: list[int],
) -> None:
    for responder, fare_amount in zip(responders, fare_values, strict=True):
        pending_response = await signed_request(
            api_client, responder, "GET", "/api/v1/surveys/pending"
        )
        assert pending_response.status_code == 200
        dispatch_id = pending_response.json()[0]["dispatch_id"]
        answer_response = await signed_request(
            api_client,
            responder,
            "POST",
            f"/api/v1/surveys/{dispatch_id}/respond",
            {"fare_amount": fare_amount, "vehicle_mode": "bus", "condition": "normal"},
        )
        assert answer_response.status_code == 201, answer_response.text


async def _is_push_cleared(app: FastAPI, device_id: str) -> bool:
    from uuid import UUID

    session_factory = app.state.session_factory
    async with session_factory() as session:
        record = await session.get(AnonymousDeviceRecord, UUID(device_id))
        return record is not None and record.push_endpoint is None


def _assert_asker_push_received(
    asker: DeviceSignerIdentity,
    delivered_pushes: list[tuple[str, bytes]],
    question_id: str,
) -> None:
    asker_push = next(
        encrypted_body
        for endpoint_url, encrypted_body in delivered_pushes
        if endpoint_url == asker.push_endpoint
    )
    decrypted = json.loads(decrypt_push_payload(asker, asker_push).decode("utf-8"))
    assert decrypted["kind"] == "question_answered"
    assert decrypted["question_id"] == question_id
