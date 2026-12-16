"""Anonymous ECDSA device registration, presence updates, and VAPID key lookup."""

from __future__ import annotations

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import APIRouter, Depends, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import InvalidSignatureError
from wayfare.infrastructure.repositories.device_repository import (
    get_device_by_id,
    register_anonymous_device,
    update_device_presence,
)
from wayfare.transport.schemas import (
    DevicePresenceRequest,
    DeviceRegisterRequest,
    DeviceRegisterResponse,
)
from wayfare.transport.security import (
    AuthenticatedDevice,
    enforce_rate_limit,
    get_db_session,
    verify_anonymous_device,
)

router = APIRouter(prefix="/api/v1/devices", tags=["devices"])


@router.get("/vapid-public-key")
async def get_vapid_public_key(request: Request) -> dict[str, str]:
    """Return the server's public VAPID P-256 application server key."""
    return {"vapid_public_key": request.app.state.settings.vapid_public_key}


@router.post("/register", status_code=status.HTTP_201_CREATED)
async def register_device(
    payload: DeviceRegisterRequest,
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
    _: None = Depends(enforce_rate_limit),  # noqa: B008
) -> DeviceRegisterResponse:
    """Register an anonymous device identity via its browser-generated ECDSA public key."""
    _validate_p256_public_key(payload.public_key_pem)
    async with session.begin():
        device_record = await register_anonymous_device(
            session,
            public_key_pem=payload.public_key_pem,
            timezone=payload.timezone,
            quiet_hours_start=payload.quiet_hours_start,
            quiet_hours_end=payload.quiet_hours_end,
            weekly_survey_cap=payload.weekly_survey_cap,
        )
    return DeviceRegisterResponse(
        device_id=device_record.device_id,
        timezone=device_record.timezone,
        weekly_survey_cap=device_record.weekly_survey_cap,
        created_at=device_record.created_at,
    )


@router.patch("/presence")
async def update_presence(
    payload: DevicePresenceRequest,
    auth_device: AuthenticatedDevice = Depends(verify_anonymous_device),  # noqa: B008
    session: AsyncSession = Depends(get_db_session),  # noqa: B008
) -> dict[str, object]:
    """Update coarse H3 area cells, subscribed zones, Web Push keys, and survey budget."""
    push_sub = payload.push_subscription
    async with session.begin():
        device_record = await get_device_by_id(session, auth_device.device_id)
        if device_record is None:
            raise InvalidSignatureError("Anonymous device identity is not registered")
        updated = await update_device_presence(
            session,
            device_record,
            recent_h3_cells=payload.recent_h3_cells,
            commute_zone_slugs=payload.commute_zone_slugs,
            push_endpoint=push_sub.endpoint if push_sub else None,
            push_p256dh=push_sub.keys.p256dh if push_sub else None,
            push_auth=push_sub.keys.auth if push_sub else None,
            clear_push_subscription=payload.clear_push_subscription,
            quiet_hours_start=payload.quiet_hours_start,
            quiet_hours_end=payload.quiet_hours_end,
            weekly_survey_cap=payload.weekly_survey_cap,
            is_surveys_paused=payload.is_surveys_paused,
        )
    return {
        "device_id": str(updated.device_id),
        "has_push_subscription": bool(updated.push_endpoint),
        "is_surveys_paused": updated.is_surveys_paused,
        "weekly_survey_cap": updated.weekly_survey_cap,
        "recent_h3_count": len(updated.recent_h3_cells),
        "commute_zone_slugs": updated.commute_zone_slugs,
    }


def _validate_p256_public_key(public_key_pem: str) -> None:
    try:
        loaded = serialization.load_pem_public_key(public_key_pem.encode("utf-8"))
    except ValueError as key_error:
        raise InvalidSignatureError("Invalid SPKI PEM public key") from key_error
    if not isinstance(loaded, ec.EllipticCurvePublicKey) or loaded.curve.name != "secp256r1":
        raise InvalidSignatureError("Public key must use ECDSA P-256 (secp256r1)")
