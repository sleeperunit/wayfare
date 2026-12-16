"""Shared PostGIS testcontainer and FastAPI runtime fixtures for integration tests."""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import http_ece
import httpx
import pytest
from fastapi import FastAPI
from pydantic import SecretStr
from testcontainers.community.postgres import PostgresContainer

from tests.integration.signing_helper import (
    DeviceSignerIdentity,
    register_test_device,
    signed_request,
)
from wayfare.config import AppSettings
from wayfare.infrastructure.web_push_client import AsyncWebPushClient, generate_vapid_keypair
from wayfare.main import create_app

PACKS_DIR = Path(__file__).resolve().parents[3] / "packs"
BACKEND_DIR = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="session")
def postgis_async_url() -> Iterator[str]:
    """Start an isolated PostGIS container and run Alembic migrations once per session."""
    with PostgresContainer("postgis/postgis:17-3.5-alpine") as container:
        sync_url = container.get_connection_url()
        async_url = sync_url.replace("postgresql+psycopg2://", "postgresql+asyncpg://").replace(
            "postgresql://", "postgresql+asyncpg://"
        )
        _run_alembic_upgrade(async_url)
        yield async_url


@pytest.fixture
async def runtime_bundle(
    postgis_async_url: str,
) -> AsyncIterator[tuple[httpx.AsyncClient, FastAPI, list[tuple[str, bytes]]]]:
    """Boot the FastAPI lifespan app wired to MockTransport push capture."""
    delivered_pushes: list[tuple[str, bytes]] = []
    vapid_public, vapid_private = generate_vapid_keypair()
    push_http = _build_mock_push_http(delivered_pushes)
    push_client = AsyncWebPushClient(
        vapid_private_key=vapid_private,
        vapid_subject="mailto:ops@wayfare.local",
        http_client=push_http,
    )
    settings = AppSettings(
        database_url=SecretStr(postgis_async_url),
        vapid_public_key=vapid_public,
        vapid_private_key=SecretStr(vapid_private),
        packs_directory=PACKS_DIR,
        survey_scheduler_enabled=False,
        road_routing_enabled=False,
    )
    app = create_app(
        settings,
        push_client_override=push_client,
        start_workers=False,
        seed_on_startup=True,
    )
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield client, app, delivered_pushes
    await push_http.aclose()


def _run_alembic_upgrade(async_url: str) -> None:
    env_vars = {
        **os.environ,
        "DATABASE_URL": async_url,
        "VAPID_PUBLIC_KEY": "test_vapid_public_key_placeholder",
        "VAPID_PRIVATE_KEY": "test_vapid_private_key_placeholder",
    }
    completed = subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=str(BACKEND_DIR),
        env=env_vars,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr


def _build_mock_push_http(delivered: list[tuple[str, bytes]]) -> httpx.AsyncClient:
    def handle_request(request: httpx.Request) -> httpx.Response:
        target_url = str(request.url)
        if "/gone/" in target_url:
            return httpx.Response(410, text="Gone")
        delivered.append((target_url, request.content))
        return httpx.Response(201, text="Created")

    return httpx.AsyncClient(transport=httpx.MockTransport(handle_request))


async def register_device_with_presence(
    api_client: httpx.AsyncClient,
    push_endpoint: str,
    h3_cells: list[str],
    zone_slugs: list[str],
) -> DeviceSignerIdentity:
    """Register an anonymous test device and configure active push subscription presence."""
    device = await register_test_device(api_client, push_endpoint)
    presence_response = await signed_request(
        api_client,
        device,
        "PATCH",
        "/api/v1/devices/presence",
        {
            "recent_h3_cells": h3_cells,
            "commute_zone_slugs": zone_slugs,
            "quiet_hours_start": "03:00",
            "quiet_hours_end": "03:00",
            "push_subscription": {
                "endpoint": device.push_endpoint,
                "keys": {"p256dh": device.push_p256dh_b64, "auth": device.push_auth_b64},
            },
        },
    )
    assert presence_response.status_code == 200, presence_response.text
    return device


def decrypt_push_payload(identity: DeviceSignerIdentity, ciphertext: bytes) -> bytes:
    """Decrypt RFC 8291 aes128gcm Web Push payload for test verification."""
    decrypted: bytes = http_ece.decrypt(
        ciphertext,
        private_key=identity.push_private_key,
        auth_secret=identity.push_auth_secret,
        version="aes128gcm",
    )
    return decrypted
