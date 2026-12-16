"""Non-blocking async RFC 8291/8292 Web Push client over HTTP/2."""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from enum import StrEnum
from urllib.parse import urlparse

import http_ece
import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from py_vapid import Vapid02


class PushOutcome(StrEnum):
    """Delivery outcome classified for outbox retry or subscription pruning."""

    SENT = "sent"
    EXPIRED_SUBSCRIPTION = "expired_subscription"
    RETRYABLE_ERROR = "retryable_error"
    PERMANENT_ERROR = "permanent_error"


@dataclass(frozen=True, slots=True)
class PushSubscriptionTarget:
    """Subscriber push endpoint and ECDH/auth encryption secrets."""

    endpoint: str
    p256dh: str
    auth: str


@dataclass(frozen=True, slots=True)
class PushDeliveryResult:
    """Structured delivery response from the push service."""

    outcome: PushOutcome
    status_code: int | None
    detail: str


def generate_vapid_keypair() -> tuple[str, str]:
    """Generate a fresh URL-safe base64 VAPID P-256 (public_key, private_key) pair.

    Returns:
        Tuple of uncompressed base64url public key and raw 32-byte base64url private key.
    """
    vapid = Vapid02()
    vapid.generate_keys()
    raw_public = vapid.public_key.public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    raw_private = vapid.private_key.private_numbers().private_value.to_bytes(32, "big")
    public_encoded = base64.urlsafe_b64encode(raw_public).rstrip(b"=").decode("ascii")
    private_encoded = base64.urlsafe_b64encode(raw_private).rstrip(b"=").decode("ascii")
    return public_encoded, private_encoded


def load_vapid_signer(private_key_text: str) -> Vapid02:
    """Instantiate a Vapid02 signer from either PEM or base64url raw private key text.

    Args:
        private_key_text: PEM block or base64url-encoded 32-byte scalar.

    Returns:
        Configured Vapid02 signer ready to generate Authorization headers.
    """
    trimmed = private_key_text.strip()
    if trimmed.startswith("-----BEGIN"):
        return Vapid02.from_pem(trimmed.encode("utf-8"))
    return Vapid02.from_raw(trimmed.encode("ascii"))


class AsyncWebPushClient:
    """Asynchronous Web Push sender encrypting payloads per RFC 8291."""

    def __init__(
        self,
        *,
        vapid_private_key: str,
        vapid_subject: str,
        http_client: httpx.AsyncClient | None = None,
        timeout_seconds: float = 8.0,
    ) -> None:
        self._vapid = load_vapid_signer(vapid_private_key)
        self._vapid_subject = vapid_subject
        self._owns_client = http_client is None
        self._http_client = http_client or httpx.AsyncClient(
            http2=True,
            timeout=httpx.Timeout(timeout_seconds),
        )

    async def aclose(self) -> None:
        """Close the managed HTTP client when owned by this instance."""
        if self._owns_client:
            await self._http_client.aclose()

    async def send_notification(
        self,
        target: PushSubscriptionTarget,
        payload: dict[str, object],
        *,
        topic: str,
        ttl_seconds: int = 1800,
    ) -> PushDeliveryResult:
        """Encrypt and transmit one JSON push payload to a subscriber endpoint.

        Args:
            target: Subscriber endpoint URL and P-256/auth secrets.
            payload: JSON-serializable notification message.
            topic: Coalescing topic header for push services.
            ttl_seconds: Time-to-live requested from the push relay.

        Returns:
            PushDeliveryResult indicating sent, expired, retryable, or permanent failure.
        """
        try:
            encrypted_body = _encrypt_aes128gcm(payload, target.p256dh, target.auth)
            headers = self._build_headers(target.endpoint, topic, ttl_seconds)
        except ValueError as encoding_error:
            return PushDeliveryResult(PushOutcome.PERMANENT_ERROR, None, str(encoding_error))
        return await self._post_encrypted(target.endpoint, encrypted_body, headers)

    def _build_headers(self, endpoint: str, topic: str, ttl_seconds: int) -> dict[str, str]:
        parsed = urlparse(endpoint)
        audience = f"{parsed.scheme}://{parsed.netloc}"
        vapid_headers = self._vapid.sign({"sub": self._vapid_subject, "aud": audience})
        return {
            "Authorization": str(vapid_headers["Authorization"]),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "TTL": str(max(60, ttl_seconds)),
            "Topic": topic[:32],
            "Urgency": "normal",
        }

    async def _post_encrypted(
        self,
        endpoint: str,
        encrypted_body: bytes,
        headers: dict[str, str],
    ) -> PushDeliveryResult:
        try:
            response = await self._http_client.post(
                endpoint, content=encrypted_body, headers=headers
            )
        except httpx.HTTPError as transport_error:
            return PushDeliveryResult(PushOutcome.RETRYABLE_ERROR, None, str(transport_error))
        return _classify_status(response.status_code)


def _encrypt_aes128gcm(payload: dict[str, object], p256dh_b64: str, auth_b64: str) -> bytes:
    receiver_public_bytes = _decode_urlsafe_b64(p256dh_b64)
    auth_secret_bytes = _decode_urlsafe_b64(auth_b64)
    plaintext_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    ephemeral_private = ec.generate_private_key(ec.SECP256R1())
    encrypted: bytes = http_ece.encrypt(
        plaintext_bytes,
        private_key=ephemeral_private,
        dh=receiver_public_bytes,
        auth_secret=auth_secret_bytes,
        version="aes128gcm",
    )
    return encrypted


def _decode_urlsafe_b64(encoded_value: str) -> bytes:
    padding_needed = (-len(encoded_value)) % 4
    padded = encoded_value + ("=" * padding_needed)
    return base64.urlsafe_b64decode(padded.encode("ascii"))


def _classify_status(status_code: int) -> PushDeliveryResult:
    if 200 <= status_code < 300:
        return PushDeliveryResult(PushOutcome.SENT, status_code, "Accepted by push relay")
    if status_code in (404, 410):
        return PushDeliveryResult(
            PushOutcome.EXPIRED_SUBSCRIPTION,
            status_code,
            "Subscription gone",
        )
    if status_code == 429 or status_code >= 500:
        return PushDeliveryResult(
            PushOutcome.RETRYABLE_ERROR,
            status_code,
            f"Transient push status {status_code}",
        )
    return PushDeliveryResult(
        PushOutcome.PERMANENT_ERROR,
        status_code,
        f"Rejected with status {status_code}",
    )
