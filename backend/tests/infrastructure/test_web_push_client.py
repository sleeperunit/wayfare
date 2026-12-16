"""Unit tests for async RFC 8291/8292 Web Push delivery and status classification."""

from __future__ import annotations

import base64
import json

import http_ece
import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from wayfare.infrastructure.web_push_client import (
    AsyncWebPushClient,
    PushOutcome,
    PushSubscriptionTarget,
    generate_vapid_keypair,
)


async def test_should_encrypt_payload_with_vapid_headers_and_return_sent() -> None:
    # Arrange
    _, vapid_private = generate_vapid_keypair()
    subscriber_private = ec.generate_private_key(ec.SECP256R1())
    subscriber_public = subscriber_private.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    auth_secret = b"wayfare-auth-key"
    captured: dict[str, object] = {}

    def handle_push(request: httpx.Request) -> httpx.Response:
        captured["headers"] = dict(request.headers)
        captured["body"] = request.content
        return httpx.Response(201, text="Created")

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle_push))
    push_sender = AsyncWebPushClient(
        vapid_private_key=vapid_private,
        vapid_subject="mailto:ops@wayfare.local",
        http_client=client,
    )
    target = PushSubscriptionTarget(
        endpoint="https://push.example.test/sub/123",
        p256dh=base64.urlsafe_b64encode(subscriber_public).rstrip(b"=").decode("ascii"),
        auth=base64.urlsafe_b64encode(auth_secret).rstrip(b"=").decode("ascii"),
    )

    # Act
    delivery = await push_sender.send_notification(
        target,
        {"kind": "survey_request", "median_fare": 350},
        topic="survey-topic",
    )
    await client.aclose()

    # Assert
    assert delivery.outcome == PushOutcome.SENT
    headers = captured["headers"]
    assert isinstance(headers, dict)
    assert headers["content-encoding"] == "aes128gcm"
    assert headers["authorization"].startswith("vapid ")
    decrypted_bytes = http_ece.decrypt(
        captured["body"],
        private_key=subscriber_private,
        auth_secret=auth_secret,
        version="aes128gcm",
    )
    assert json.loads(decrypted_bytes.decode("utf-8"))["median_fare"] == 350


async def test_should_classify_410_expired_and_503_retryable_status_codes() -> None:
    # Arrange
    _, vapid_private = generate_vapid_keypair()
    subscriber_public = (
        ec.generate_private_key(ec.SECP256R1())
        .public_key()
        .public_bytes(
            serialization.Encoding.X962,
            serialization.PublicFormat.UncompressedPoint,
        )
    )
    target = PushSubscriptionTarget(
        endpoint="https://push.example.test/sub/410",
        p256dh=base64.urlsafe_b64encode(subscriber_public).rstrip(b"=").decode("ascii"),
        auth=base64.urlsafe_b64encode(b"0123456789abcdef").rstrip(b"=").decode("ascii"),
    )
    status_sequence = iter([410, 503, 429, 400])

    def handle_push(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(next(status_sequence))

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle_push))
    push_sender = AsyncWebPushClient(
        vapid_private_key=vapid_private,
        vapid_subject="mailto:ops@wayfare.local",
        http_client=client,
    )

    # Act
    expired = await push_sender.send_notification(target, {"ping": 1}, topic="t1")
    unavailable = await push_sender.send_notification(target, {"ping": 2}, topic="t2")
    throttled = await push_sender.send_notification(target, {"ping": 3}, topic="t3")
    rejected = await push_sender.send_notification(target, {"ping": 4}, topic="t4")
    await client.aclose()

    # Assert
    assert expired.outcome == PushOutcome.EXPIRED_SUBSCRIPTION
    assert unavailable.outcome == PushOutcome.RETRYABLE_ERROR
    assert throttled.outcome == PushOutcome.RETRYABLE_ERROR
    assert rejected.outcome == PushOutcome.PERMANENT_ERROR
