"""ECDSA P-256 device authentication and token-bucket rate limiting dependencies."""

from __future__ import annotations

import base64
import hashlib
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass
from uuid import UUID

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from fastapi import Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import InvalidSignatureError, RateLimitExceededError
from wayfare.infrastructure.database import open_session
from wayfare.infrastructure.repositories.device_repository import get_device_by_id

MAX_TIMESTAMP_SKEW_SECONDS = 300


@dataclass(frozen=True, slots=True)
class AuthenticatedDevice:
    """Verified anonymous device identity bound to the incoming signed request."""

    device_id: UUID
    public_key_pem: str
    trust_score: float


@dataclass(slots=True)
class _BucketState:
    tokens: float
    last_refill_monotonic: float


class TokenBucketRateLimiter:
    """In-process sliding token bucket keyed by (device_id or anonymous, IP prefix)."""

    def __init__(self, requests_per_minute: int) -> None:
        self._capacity = float(max(5, requests_per_minute))
        self._refill_rate_per_second = self._capacity / 60.0
        self._buckets: dict[str, _BucketState] = {}

    def consume_or_raise(self, bucket_key: str) -> None:
        """Deduct one request token or raise RateLimitExceededError."""
        now_monotonic = time.monotonic()
        bucket = self._buckets.get(bucket_key)
        if bucket is None:
            self._buckets[bucket_key] = _BucketState(self._capacity - 1.0, now_monotonic)
            return
        elapsed = max(0.0, now_monotonic - bucket.last_refill_monotonic)
        bucket.tokens = min(self._capacity, bucket.tokens + elapsed * self._refill_rate_per_second)
        bucket.last_refill_monotonic = now_monotonic
        if bucket.tokens < 1.0:
            raise RateLimitExceededError("Too many requests; slow down and retry shortly")
        bucket.tokens -= 1.0


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    """FastAPI dependency yielding a scoped AsyncSession from app state."""
    session_factory = request.app.state.session_factory
    async with open_session(session_factory) as db_session:
        yield db_session


async def enforce_rate_limit(request: Request) -> None:
    """Enforce per-device / IP-prefix burst backpressure."""
    limiter: TokenBucketRateLimiter = request.app.state.rate_limiter
    client_host = request.client.host if request.client else "unknown"
    device_header = request.headers.get("X-Device-Id", "anon")
    limiter.consume_or_raise(f"{device_header}:{client_host}")


async def verify_anonymous_device(
    request: Request,
    _: None = Depends(enforce_rate_limit),  # noqa: B008
) -> AuthenticatedDevice:
    """Verify ECDSA P-256 request signature, timestamp skew, and device registration.

    Uses a dedicated read session so route handlers can open `session.begin()` cleanly.

    Canonical string:
        `{METHOD}\\n{PATH}\\n{X-Timestamp}\\n{SHA256_HEX(BODY)}\\n{Idempotency-Key}`
    """
    device_uuid = _parse_device_uuid(request.headers.get("X-Device-Id"))
    timestamp_text = _verify_fresh_timestamp(request.headers.get("X-Timestamp"))
    signature_bytes = _decode_signature_header(request.headers.get("X-Signature"))
    session_factory = request.app.state.session_factory
    async with open_session(session_factory) as auth_session:
        device_record = await get_device_by_id(auth_session, device_uuid)
    if device_record is None:
        raise InvalidSignatureError("Anonymous device identity is not registered")
    raw_body = await request.body()
    body_digest = hashlib.sha256(raw_body).hexdigest()
    idempotency_key = request.headers.get("Idempotency-Key", "")
    canonical_payload = (
        f"{request.method.upper()}\n{request.url.path}\n"
        f"{timestamp_text}\n{body_digest}\n{idempotency_key}"
    ).encode()
    _verify_ecdsa_signature(device_record.public_key_pem, canonical_payload, signature_bytes)
    return AuthenticatedDevice(
        device_id=device_record.device_id,
        public_key_pem=device_record.public_key_pem,
        trust_score=device_record.trust_score,
    )


def require_idempotency_key(request: Request) -> str:
    """Extract and validate non-empty Idempotency-Key header for mutating endpoints."""
    key_value = request.headers.get("Idempotency-Key", "").strip()
    if not key_value or len(key_value) > 128:
        raise InvalidSignatureError("Missing or invalid Idempotency-Key header")
    return key_value


def _parse_device_uuid(raw_device_id: str | None) -> UUID:
    if not raw_device_id:
        raise InvalidSignatureError("Missing X-Device-Id header")
    try:
        return UUID(raw_device_id)
    except ValueError as uuid_error:
        raise InvalidSignatureError("Invalid X-Device-Id UUID format") from uuid_error


def _verify_fresh_timestamp(timestamp_header: str | None) -> str:
    if not timestamp_header:
        raise InvalidSignatureError("Missing X-Timestamp header")
    try:
        epoch_seconds = int(timestamp_header)
    except ValueError as parse_error:
        raise InvalidSignatureError("Invalid X-Timestamp header") from parse_error
    skew = abs(time.time() - epoch_seconds)
    if skew > MAX_TIMESTAMP_SKEW_SECONDS:
        raise InvalidSignatureError("Request timestamp outside allowed 300s clock skew")
    return timestamp_header


def _decode_signature_header(signature_header: str | None) -> bytes:
    if not signature_header:
        raise InvalidSignatureError("Missing X-Signature header")
    try:
        padding_needed = (-len(signature_header)) % 4
        padded = signature_header + ("=" * padding_needed)
        return base64.urlsafe_b64decode(padded.encode("ascii"))
    except ValueError as decode_error:
        raise InvalidSignatureError("Malformed base64url X-Signature header") from decode_error


def _verify_ecdsa_signature(
    public_key_pem: str,
    canonical_payload: bytes,
    raw_signature: bytes,
) -> None:
    try:
        public_key = serialization.load_pem_public_key(public_key_pem.encode("utf-8"))
    except ValueError as key_error:
        raise InvalidSignatureError("Corrupted stored public key") from key_error
    if not isinstance(public_key, ec.EllipticCurvePublicKey):
        raise InvalidSignatureError("Device public key must be ECDSA")
    der_signature = _normalize_p1363_or_der(raw_signature)
    try:
        public_key.verify(der_signature, canonical_payload, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as verify_error:
        raise InvalidSignatureError("ECDSA request signature verification failed") from verify_error


def _normalize_p1363_or_der(raw_signature: bytes) -> bytes:
    # Browser Web Crypto ECDSA produces 64-byte IEEE P1363 (r || s); Python expects ASN.1 DER.
    if len(raw_signature) == 64:
        r_component = int.from_bytes(raw_signature[:32], "big")
        s_component = int.from_bytes(raw_signature[32:], "big")
        return encode_dss_signature(r_component, s_component)
    return raw_signature
