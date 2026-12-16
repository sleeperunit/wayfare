"""Cryptographic signing and Web Push test helpers for API integration tests."""

from __future__ import annotations

import base64
import hashlib
import json
import time
from dataclasses import dataclass
from uuid import uuid4

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature


@dataclass(frozen=True, slots=True)
class DeviceSignerIdentity:
    """In-memory anonymous ECDSA identity + Web Push receiver keys for integration tests."""

    device_id: str
    private_key: ec.EllipticCurvePrivateKey
    public_key_pem: str
    push_private_key: ec.EllipticCurvePrivateKey
    push_p256dh_b64: str
    push_auth_secret: bytes
    push_auth_b64: str
    push_endpoint: str


def generate_test_device_identity(push_endpoint: str) -> DeviceSignerIdentity:
    """Create a fresh P-256 signing identity and Web Push ECDH subscriber keys."""
    signing_private = ec.generate_private_key(ec.SECP256R1())
    signing_pem = (
        signing_private.public_key()
        .public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("utf-8")
    )
    push_private = ec.generate_private_key(ec.SECP256R1())
    push_public_raw = push_private.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    auth_secret = b"wayfare-test-sec"
    return DeviceSignerIdentity(
        device_id="",
        private_key=signing_private,
        public_key_pem=signing_pem,
        push_private_key=push_private,
        push_p256dh_b64=base64.urlsafe_b64encode(push_public_raw).rstrip(b"=").decode("ascii"),
        push_auth_secret=auth_secret,
        push_auth_b64=base64.urlsafe_b64encode(auth_secret).rstrip(b"=").decode("ascii"),
        push_endpoint=push_endpoint,
    )


async def register_test_device(
    api_client: httpx.AsyncClient,
    push_endpoint: str,
) -> DeviceSignerIdentity:
    """Register an anonymous device against POST /api/v1/devices/register."""
    draft = generate_test_device_identity(push_endpoint)
    response = await api_client.post(
        "/api/v1/devices/register",
        json={"public_key_pem": draft.public_key_pem, "timezone": "Africa/Lagos"},
    )
    assert response.status_code == 201, response.text
    assigned_id = str(response.json()["device_id"])
    return DeviceSignerIdentity(
        device_id=assigned_id,
        private_key=draft.private_key,
        public_key_pem=draft.public_key_pem,
        push_private_key=draft.push_private_key,
        push_p256dh_b64=draft.push_p256dh_b64,
        push_auth_secret=draft.push_auth_secret,
        push_auth_b64=draft.push_auth_b64,
        push_endpoint=draft.push_endpoint,
    )


def build_signed_headers(
    identity: DeviceSignerIdentity,
    method: str,
    path: str,
    body_bytes: bytes,
    *,
    idempotency_key: str | None = None,
    timestamp_override: int | None = None,
    use_p1363_format: bool = True,
) -> dict[str, str]:
    """Sign an API request identically to browser Web Crypto ECDSA P-256."""
    epoch_seconds = str(timestamp_override or int(time.time()))
    idem_value = idempotency_key if idempotency_key is not None else str(uuid4())
    body_digest = hashlib.sha256(body_bytes).hexdigest()
    canonical = (f"{method.upper()}\n{path}\n{epoch_seconds}\n{body_digest}\n{idem_value}").encode()
    der_sig = identity.private_key.sign(canonical, ec.ECDSA(hashes.SHA256()))
    raw_sig = _der_to_p1363(der_sig) if use_p1363_format else der_sig
    encoded_sig = base64.urlsafe_b64encode(raw_sig).rstrip(b"=").decode("ascii")
    return {
        "Content-Type": "application/json",
        "X-Device-Id": identity.device_id,
        "X-Timestamp": epoch_seconds,
        "X-Signature": encoded_sig,
        "Idempotency-Key": idem_value,
    }


async def signed_request(
    api_client: httpx.AsyncClient,
    identity: DeviceSignerIdentity,
    method: str,
    path: str,
    payload: dict[str, object] | None = None,
    *,
    idempotency_key: str | None = None,
    timestamp_override: int | None = None,
    use_p1363_format: bool = True,
) -> httpx.Response:
    """Execute a signed JSON request against the FastAPI ASGI client."""
    body_bytes = (
        json.dumps(payload, separators=(",", ":")).encode("utf-8") if payload is not None else b""
    )
    headers = build_signed_headers(
        identity,
        method,
        path,
        body_bytes,
        idempotency_key=idempotency_key,
        timestamp_override=timestamp_override,
        use_p1363_format=use_p1363_format,
    )
    return await api_client.request(method, path, content=body_bytes, headers=headers)


def _der_to_p1363(der_signature: bytes) -> bytes:
    r_value, s_value = decode_dss_signature(der_signature)
    return r_value.to_bytes(32, "big") + s_value.to_bytes(32, "big")
