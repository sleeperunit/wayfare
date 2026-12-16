"""SQLAlchemy 2.x + GeoAlchemy2 ORM models for Wayfare persistence."""

from __future__ import annotations

from datetime import datetime
from uuid import UUID, uuid4

from geoalchemy2 import Geometry
from geoalchemy2.elements import WKBElement, WKTElement
from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.dialects.postgresql import UUID as PG_UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    """Declarative base for all Wayfare relational and spatial tables."""


class AnonymousDeviceRecord(Base):
    """Anonymous PWA device identity, coarse H3 cells, and Web Push settings."""

    __tablename__ = "anonymous_devices"
    __table_args__ = (
        CheckConstraint("trust_score BETWEEN 0.1 AND 2.0", name="ck_device_trust_range"),
        CheckConstraint("weekly_survey_cap BETWEEN 0 AND 14", name="ck_device_weekly_cap"),
        Index("ix_devices_recent_h3_gin", "recent_h3_cells", postgresql_using="gin"),
        Index("ix_devices_commute_zones_gin", "commute_zone_slugs", postgresql_using="gin"),
    )

    device_id: Mapped[UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid4)
    public_key_pem: Mapped[str] = mapped_column(Text, nullable=False)
    push_endpoint: Mapped[str | None] = mapped_column(Text, nullable=True)
    push_p256dh: Mapped[str | None] = mapped_column(Text, nullable=True)
    push_auth: Mapped[str | None] = mapped_column(Text, nullable=True)
    recent_h3_cells: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False, default=list)
    commute_zone_slugs: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False, default=list)
    quiet_hours_start: Mapped[str] = mapped_column(String(5), nullable=False, default="21:30")
    quiet_hours_end: Mapped[str] = mapped_column(String(5), nullable=False, default="06:30")
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="Africa/Lagos")
    weekly_survey_cap: Mapped[int] = mapped_column(Integer, nullable=False, default=2)
    is_surveys_paused: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    trust_score: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    last_surveyed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class CityPackRecord(Base):
    """Registered open-source City Pack metadata and bounding polygon."""

    __tablename__ = "city_packs"

    pack_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    version: Mapped[str] = mapped_column(String(32), nullable=False)
    display_name: Mapped[str] = mapped_column(String(128), nullable=False)
    currency_code: Mapped[str] = mapped_column(String(3), nullable=False, default="NGN")
    currency_symbol: Mapped[str] = mapped_column(String(4), nullable=False, default="NGN")
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="Africa/Lagos")
    bbox_geom: Mapped[WKBElement | WKTElement] = mapped_column(
        Geometry(geometry_type="POLYGON", srid=4326), nullable=False
    )
    metadata_json: Mapped[dict[str, object]] = mapped_column(JSONB, nullable=False, default=dict)
    compiled_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class StopZoneRecord(Base):
    """Canonical fuzzy boarding zone or junction landmark."""

    __tablename__ = "stop_zones"
    __table_args__ = (
        UniqueConstraint("pack_id", "slug", name="uq_stop_pack_slug"),
        Index("ix_stop_zones_h3", "h3_cell_res8"),
    )

    stop_id: Mapped[UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid4)
    pack_id: Mapped[str] = mapped_column(
        ForeignKey("city_packs.pack_id", ondelete="CASCADE"), nullable=False
    )
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    aliases: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False, default=list)
    zone_name: Mapped[str] = mapped_column(String(96), nullable=False)
    boarding_hint: Mapped[str] = mapped_column(Text, nullable=False)
    centroid: Mapped[WKBElement | WKTElement] = mapped_column(
        Geometry(geometry_type="POINT", srid=4326), nullable=False
    )
    radius_meters: Mapped[float] = mapped_column(Float, nullable=False, default=85.0)
    h3_cell_res8: Mapped[str] = mapped_column(String(20), nullable=False)


class CorridorRecord(Base):
    """Directed informal transit corridor linking two stop zones."""

    __tablename__ = "corridors"
    __table_args__ = (
        UniqueConstraint("pack_id", "slug", name="uq_corridor_pack_slug"),
        CheckConstraint("off_peak_fare_min >= 0", name="ck_corridor_off_peak_min_pos"),
        CheckConstraint("peak_fare_max >= peak_fare_min", name="ck_corridor_peak_order"),
        Index("ix_corridors_h3_gin", "h3_cells_res8", postgresql_using="gin"),
    )

    corridor_id: Mapped[UUID] = mapped_column(
        PG_UUID(as_uuid=True), primary_key=True, default=uuid4
    )
    pack_id: Mapped[str] = mapped_column(
        ForeignKey("city_packs.pack_id", ondelete="CASCADE"), nullable=False
    )
    slug: Mapped[str] = mapped_column(String(96), nullable=False)
    origin_stop_id: Mapped[UUID] = mapped_column(
        ForeignKey("stop_zones.stop_id", ondelete="CASCADE"), nullable=False
    )
    destination_stop_id: Mapped[UUID] = mapped_column(
        ForeignKey("stop_zones.stop_id", ondelete="CASCADE"), nullable=False
    )
    callout_label: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    vehicle_modes: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False, default=list)
    path_geom: Mapped[WKBElement | WKTElement] = mapped_column(
        Geometry(geometry_type="LINESTRING", srid=4326), nullable=False
    )
    h3_cells_res8: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False, default=list)
    off_peak_fare_min: Mapped[int] = mapped_column(Integer, nullable=False)
    off_peak_fare_max: Mapped[int] = mapped_column(Integer, nullable=False)
    peak_fare_min: Mapped[int] = mapped_column(Integer, nullable=False)
    peak_fare_max: Mapped[int] = mapped_column(Integer, nullable=False)
    headway_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=5)
    estimated_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=20)
    confirmation_count: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    verification_status: Mapped[str] = mapped_column(String(24), nullable=False, default="seeded")
    confidence_score: Mapped[float] = mapped_column(Float, nullable=False, default=0.6)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    origin_stop: Mapped[StopZoneRecord] = relationship(foreign_keys=[origin_stop_id])
    destination_stop: Mapped[StopZoneRecord] = relationship(foreign_keys=[destination_stop_id])


class TripSubmissionRecord(Base):
    """Idempotent crowdsourced ride & tfare submission with optional trimmed GPS path."""

    __tablename__ = "trip_submissions"
    __table_args__ = (CheckConstraint("fare_amount > 0", name="ck_trip_fare_positive"),)

    submission_id: Mapped[UUID] = mapped_column(
        PG_UUID(as_uuid=True), primary_key=True, default=uuid4
    )
    idempotency_key: Mapped[str] = mapped_column(String(128), nullable=False, unique=True)
    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"), nullable=False
    )
    corridor_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("corridors.corridor_id", ondelete="SET NULL"), nullable=True
    )
    origin_label: Mapped[str] = mapped_column(String(128), nullable=False)
    destination_label: Mapped[str] = mapped_column(String(128), nullable=False)
    vehicle_mode: Mapped[str] = mapped_column(String(32), nullable=False)
    fare_amount: Mapped[int] = mapped_column(Integer, nullable=False)
    currency_code: Mapped[str] = mapped_column(String(3), nullable=False, default="NGN")
    time_bucket: Mapped[str] = mapped_column(String(24), nullable=False)
    condition: Mapped[str] = mapped_column(String(32), nullable=False, default="normal")
    trimmed_geom: Mapped[WKBElement | WKTElement | None] = mapped_column(
        Geometry(geometry_type="LINESTRING", srid=4326), nullable=True
    )
    boarding_tip: Mapped[str | None] = mapped_column(String(200), nullable=True)
    driver_callout: Mapped[str | None] = mapped_column(String(128), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class FareQuestionRecord(Base):
    """Live Ask Tfare question broadcast to nearby anonymous commuters."""

    __tablename__ = "fare_questions"
    __table_args__ = (Index("ix_questions_status_expires", "status", "expires_at"),)

    question_id: Mapped[UUID] = mapped_column(
        PG_UUID(as_uuid=True), primary_key=True, default=uuid4
    )
    idempotency_key: Mapped[str] = mapped_column(String(128), nullable=False, unique=True)
    asker_device_id: Mapped[UUID] = mapped_column(
        ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"), nullable=False
    )
    pack_id: Mapped[str] = mapped_column(
        ForeignKey("city_packs.pack_id", ondelete="CASCADE"), nullable=False
    )
    origin_label: Mapped[str] = mapped_column(String(128), nullable=False)
    destination_label: Mapped[str] = mapped_column(String(128), nullable=False)
    target_h3_cells: Mapped[list[str]] = mapped_column(ARRAY(Text), nullable=False, default=list)
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="open")
    target_response_count: Mapped[int] = mapped_column(Integer, nullable=False, default=3)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    analysis_json: Mapped[dict[str, object] | None] = mapped_column(JSONB, nullable=True)
    asker_notified_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    dispatches: Mapped[list[SurveyDispatchRecord]] = relationship(back_populates="question")


class SurveyDispatchRecord(Base):
    """Individual geo-targeted or randomized analytical micro-survey dispatched to one device."""

    __tablename__ = "survey_dispatches"
    __table_args__ = (Index("ix_dispatches_device_status", "target_device_id", "delivery_status"),)

    dispatch_id: Mapped[UUID] = mapped_column(
        PG_UUID(as_uuid=True), primary_key=True, default=uuid4
    )
    survey_kind: Mapped[str] = mapped_column(String(32), nullable=False)
    question_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("fare_questions.question_id", ondelete="CASCADE"), nullable=True
    )
    corridor_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("corridors.corridor_id", ondelete="SET NULL"), nullable=True
    )
    target_device_id: Mapped[UUID] = mapped_column(
        ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"), nullable=False
    )
    prompt_payload_json: Mapped[dict[str, object]] = mapped_column(
        JSONB, nullable=False, default=dict
    )
    delivery_status: Mapped[str] = mapped_column(String(24), nullable=False, default="pending")
    answered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    question: Mapped[FareQuestionRecord | None] = relationship(back_populates="dispatches")
    response: Mapped[SurveyResponseRecord | None] = relationship(back_populates="dispatch")


class SurveyResponseRecord(Base):
    """Structured 5-second commuter reply tied 1:1 to a SurveyDispatchRecord."""

    __tablename__ = "survey_responses"
    __table_args__ = (
        CheckConstraint(
            "is_skipped OR fare_amount > 0", name="ck_response_fare_positive_unless_skipped"
        ),
    )

    response_id: Mapped[UUID] = mapped_column(
        PG_UUID(as_uuid=True), primary_key=True, default=uuid4
    )
    dispatch_id: Mapped[UUID] = mapped_column(
        ForeignKey("survey_dispatches.dispatch_id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
    )
    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"), nullable=False
    )
    fare_amount: Mapped[int | None] = mapped_column(Integer, nullable=True)
    vehicle_mode: Mapped[str | None] = mapped_column(String(32), nullable=True)
    condition: Mapped[str] = mapped_column(String(32), nullable=False, default="normal")
    landmark_tip: Mapped[str | None] = mapped_column(String(200), nullable=True)
    is_skipped: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    dispatch: Mapped[SurveyDispatchRecord] = relationship(back_populates="response")


class PushOutboxRecord(Base):
    """Transactional outbox table drained via FOR UPDATE SKIP LOCKED push worker."""

    __tablename__ = "push_outbox"
    __table_args__ = (Index("ix_push_outbox_pending", "status", "next_attempt_at"),)

    outbox_id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    device_id: Mapped[UUID] = mapped_column(
        ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"), nullable=False
    )
    payload_json: Mapped[dict[str, object]] = mapped_column(JSONB, nullable=False)
    topic: Mapped[str] = mapped_column(String(64), nullable=False)
    ttl_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=1800)
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="queued")
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_attempt_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
