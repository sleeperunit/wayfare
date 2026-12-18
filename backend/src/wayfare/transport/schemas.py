"""Strict Pydantic v2 request and response contracts for Wayfare HTTP API."""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

import h3
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from wayfare.domain.models import TimeBucket, TripCondition, VehicleMode

_MAX_TRACE_POINTS = 60


class ErrorDetailDTO(BaseModel):
    """Redacted client-safe error structure."""

    model_config = ConfigDict(extra="forbid")

    code: str
    message: str
    timestamp: str


class ErrorEnvelopeDTO(BaseModel):
    """Top-level error payload returned for all API failures."""

    model_config = ConfigDict(extra="forbid")

    error: ErrorDetailDTO


class DeviceRegisterRequest(BaseModel):
    """Payload to register an anonymous ECDSA P-256 device identity."""

    model_config = ConfigDict(extra="forbid")

    public_key_pem: str = Field(min_length=64, max_length=2048)
    timezone: str = Field(default="Africa/Lagos", min_length=3, max_length=64)
    quiet_hours_start: str = Field(default="21:30", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    quiet_hours_end: str = Field(default="06:30", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    weekly_survey_cap: int = Field(default=2, ge=0, le=14)


class DeviceRegisterResponse(BaseModel):
    """Issued anonymous device identifier."""

    device_id: UUID
    timezone: str
    weekly_survey_cap: int
    created_at: datetime


class PushSubscriptionKeysDTO(BaseModel):
    """Web Push ECDH P-256 and auth secret keys from browser PushManager."""

    model_config = ConfigDict(extra="forbid")

    p256dh: str = Field(min_length=16, max_length=256)
    auth: str = Field(min_length=8, max_length=128)


class PushSubscriptionDTO(BaseModel):
    """Web Push subscription envelope sent by the PWA."""

    model_config = ConfigDict(extra="forbid")

    endpoint: str = Field(min_length=12, max_length=2048)
    keys: PushSubscriptionKeysDTO

    @field_validator("endpoint")
    @classmethod
    def _validate_https_endpoint(cls, endpoint_url: str) -> str:
        if not endpoint_url.startswith(("https://", "http://localhost", "http://127.0.0.1")):
            raise ValueError("Push endpoint must use HTTPS")
        return endpoint_url


class DevicePresenceRequest(BaseModel):
    """Update coarse H3 area cells, subscribed zones, push keys, or survey settings."""

    model_config = ConfigDict(extra="forbid")

    recent_h3_cells: list[str] | None = Field(default=None, max_length=32)
    commute_zone_slugs: list[str] | None = Field(default=None, max_length=24)
    push_subscription: PushSubscriptionDTO | None = None
    clear_push_subscription: bool = False
    quiet_hours_start: str | None = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    quiet_hours_end: str | None = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    weekly_survey_cap: int | None = Field(default=None, ge=0, le=14)
    is_surveys_paused: bool | None = None

    @field_validator("recent_h3_cells")
    @classmethod
    def _validate_h3_cells(cls, cells: list[str] | None) -> list[str] | None:
        if cells is None:
            return None
        for cell_id in cells:
            if not h3.is_valid_cell(cell_id):
                raise ValueError(f"Invalid H3 cell identifier: {cell_id}")
        return cells


class TracePointDTO(BaseModel):
    """Single recorded GPS sample inside a trip submission."""

    model_config = ConfigDict(extra="forbid")

    latitude: float = Field(ge=-90.0, le=90.0)
    longitude: float = Field(ge=-180.0, le=180.0)
    recorded_at: datetime
    accuracy_meters: float = Field(default=10.0, ge=0.0, le=2000.0)
    speed_mps: float | None = Field(default=None, ge=0.0, le=80.0)


class TripSubmissionRequest(BaseModel):
    """Idempotent ride & tfare report with optional GPS trace or GPX XML."""

    model_config = ConfigDict(extra="forbid")

    origin_label: str = Field(min_length=2, max_length=128)
    destination_label: str = Field(min_length=2, max_length=128)
    vehicle_mode: VehicleMode
    fare_amount: int = Field(ge=50, le=250_000)
    currency_code: str = Field(default="NGN", min_length=3, max_length=3)
    time_bucket: TimeBucket = TimeBucket.MIDDAY
    condition: TripCondition = TripCondition.NORMAL
    boarding_tip: str | None = Field(default=None, max_length=200)
    driver_callout: str | None = Field(default=None, max_length=128)
    origin_latitude: float | None = Field(default=None, ge=-90.0, le=90.0)
    origin_longitude: float | None = Field(default=None, ge=-180.0, le=180.0)
    destination_latitude: float | None = Field(default=None, ge=-90.0, le=90.0)
    destination_longitude: float | None = Field(default=None, ge=-180.0, le=180.0)
    trace_points: list[TracePointDTO] = Field(default_factory=list, max_length=5000)
    gpx_xml: str | None = Field(default=None, max_length=2_000_000)


class TripSubmissionResponse(BaseModel):
    """Confirmed trip submission and optional snapped corridor match."""

    submission_id: UUID
    corridor_id: UUID | None
    matched_corridor_slug: str | None
    snapped_ratio: float | None
    is_duplicate: bool
    created_at: datetime


class AskQuestionRequest(BaseModel):
    """Live Ask Tfare question broadcast to nearby commuters."""

    model_config = ConfigDict(extra="forbid")

    pack_id: str = Field(min_length=2, max_length=64)
    origin_label: str = Field(min_length=2, max_length=128)
    destination_label: str = Field(min_length=2, max_length=128)
    origin_latitude: float = Field(ge=-90.0, le=90.0)
    origin_longitude: float = Field(ge=-180.0, le=180.0)
    destination_latitude: float = Field(ge=-90.0, le=90.0)
    destination_longitude: float = Field(ge=-180.0, le=180.0)
    target_zone_slugs: list[str] = Field(default_factory=list, max_length=16)


class FareSummaryDTO(BaseModel):
    """Structured fare analytics returned for cached lookup or analyzed Q&A."""

    currency_code: str
    sample_count: int
    rejected_outlier_count: int
    min_fare: int
    p25_fare: int
    median_fare: int
    p75_fare: int
    max_fare: int
    confidence_score: float
    dominant_conditions: list[str]
    mode_medians: dict[str, int]
    landmark_tips: list[str]


class AskQuestionResponse(BaseModel):
    """Question identifier, instant cached baseline summary, and survey dispatch count."""

    question_id: UUID
    asker_device_id: UUID
    status: str
    dispatched_count: int
    expires_at: datetime
    cached_summary: FareSummaryDTO
    analysis: FareSummaryDTO | None = None


class QuestionStatusResponse(BaseModel):
    """Current question state, response counts, and analyzed breakdown when ready."""

    question_id: UUID
    asker_device_id: UUID
    pack_id: str
    origin_label: str
    destination_label: str
    status: str
    dispatched_count: int
    received_response_count: int
    expires_at: datetime
    asker_notified_at: datetime | None
    analysis: FareSummaryDTO | None


class PendingSurveyDTO(BaseModel):
    """Micro-survey prompt awaiting completion on the user's device."""

    dispatch_id: UUID
    survey_kind: str
    origin_label: str
    destination_label: str
    currency_code: str
    expires_at: datetime


class SurveyAnswerRequest(BaseModel):
    """Structured 5-second micro-survey answer or skip payload."""

    model_config = ConfigDict(extra="forbid")

    is_skipped: bool = False
    fare_amount: int | None = Field(default=None, ge=50, le=250_000)
    vehicle_mode: VehicleMode | None = None
    condition: TripCondition = TripCondition.NORMAL
    landmark_tip: str | None = Field(default=None, max_length=200)

    @model_validator(mode="after")
    def _validate_fare_when_not_skipped(self) -> SurveyAnswerRequest:
        if not self.is_skipped and self.fare_amount is None:
            raise ValueError("fare_amount is required unless is_skipped is true")
        return self


class SurveyAnswerResponse(BaseModel):
    """Confirmation of submitted survey answer."""

    response_id: UUID
    dispatch_id: UUID
    question_status: str | None
    is_skipped: bool


class RouteTraceEditRequest(BaseModel):
    """Commuter-traced route polyline update with stop-by-stop map waypoints."""

    model_config = ConfigDict(extra="forbid")

    corridor_slug: str | None = Field(default=None, max_length=96)
    origin_label: str = Field(min_length=2, max_length=128)
    destination_label: str = Field(min_length=2, max_length=128)
    origin_coords: tuple[float, float] | None = None
    destination_coords: tuple[float, float] | None = None
    waypoints: list[tuple[float, float]] = Field(default_factory=list, max_length=120)
    snap_to_roads: bool = True

    @model_validator(mode="after")
    def _validate_edit(self) -> RouteTraceEditRequest:
        if not self.waypoints and self.destination_coords is None:
            raise ValueError("Provide at least one waypoint or updated destination_coords")
        # Edits supply the two endpoints separately; previews include them in waypoints.
        if self.snap_to_roads and len(self.waypoints) + 2 > _MAX_TRACE_POINTS:
            raise ValueError("Snapped edits cannot exceed the preview point limit")
        return self

    @field_validator("origin_coords", "destination_coords")
    @classmethod
    def _validate_endpoint_bounds(
        cls, pair: tuple[float, float] | None
    ) -> tuple[float, float] | None:
        if pair is None:
            return None
        lon_coord, lat_coord = pair
        if not (-180.0 <= lon_coord <= 180.0 and -90.0 <= lat_coord <= 90.0):
            raise ValueError("Endpoint coordinates out of WGS84 bounds")
        return pair

    @field_validator("waypoints")
    @classmethod
    def _validate_waypoint_bounds(
        cls, points: list[tuple[float, float]]
    ) -> list[tuple[float, float]]:
        for lon_coord, lat_coord in points:
            if not (-180.0 <= lon_coord <= 180.0 and -90.0 <= lat_coord <= 90.0):
                raise ValueError("Waypoint coordinates out of WGS84 bounds")
        return points


class RouteTracePreviewRequest(BaseModel):
    """Live road-snapping preview request while a rider taps waypoints on the map."""

    model_config = ConfigDict(extra="forbid")

    waypoints: list[tuple[float, float]] = Field(min_length=2, max_length=_MAX_TRACE_POINTS)
    snap_to_roads: bool = True
    include_road_section: bool = False

    @field_validator("waypoints")
    @classmethod
    def _validate_preview_bounds(
        cls, points: list[tuple[float, float]]
    ) -> list[tuple[float, float]]:
        for lon_coord, lat_coord in points:
            if not (-180.0 <= lon_coord <= 180.0 and -90.0 <= lat_coord <= 90.0):
                raise ValueError("Waypoint coordinates out of WGS84 bounds")
        return points


class RouteTracePreviewResponse(BaseModel):
    """Live street-snapped draft polyline returned during route editing."""

    coordinates: list[tuple[float, float]]
    snapped_to_roads: bool
    failure_reason: Literal["no_segment", "no_route"] | None = None
    unmatched_waypoint: int | None = Field(default=None, ge=0, lt=_MAX_TRACE_POINTS)
    road_section: list[tuple[float, float]] | None = Field(default=None, min_length=2)


class RouteTraceEditResponse(BaseModel):
    """Saved community-traced corridor polyline and count of pinged area commuters."""

    corridor_slug: str
    pack_id: str
    origin_slug: str
    destination_slug: str
    coordinates: list[tuple[float, float]]
    pinged_commuter_count: int
    updated_at: datetime


class RouteUpdateNoticeDTO(BaseModel):
    """Recent community route-line update broadcast to riders in the same area."""

    corridor_slug: str
    pack_id: str
    origin_name: str
    destination_name: str
    updated_at: datetime
