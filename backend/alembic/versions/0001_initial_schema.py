"""Initial PostGIS schema for Wayfare anonymous devices, packs, corridors, and Q&A.

Revision ID: 0001_initial
Revises:
Create Date: 2026-12-14 14:30:00
"""

from __future__ import annotations

from collections.abc import Sequence

import geoalchemy2
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0001_initial"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create PostGIS extension (when not pre-enabled), spatial tables, constraints, and indexes."""
    op.execute(
        """
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') THEN
                CREATE EXTENSION postgis;
            END IF;
        END
        $$;
        """
    )
    _create_anonymous_devices()
    _create_city_packs()
    _create_stop_zones()
    _create_corridors()
    _create_trip_submissions()
    _create_fare_questions()
    _create_survey_dispatches()
    _create_survey_responses()
    _create_push_outbox()


def downgrade() -> None:
    """Drop Wayfare tables in reverse dependency order."""
    op.drop_index("ix_push_outbox_pending", table_name="push_outbox")
    op.drop_table("push_outbox")
    op.drop_table("survey_responses")
    op.drop_index("ix_dispatches_device_status", table_name="survey_dispatches")
    op.drop_table("survey_dispatches")
    op.drop_index("ix_questions_status_expires", table_name="fare_questions")
    op.drop_table("fare_questions")
    op.drop_table("trip_submissions")
    op.drop_index("ix_corridors_h3_gin", table_name="corridors")
    op.drop_table("corridors")
    op.drop_index("ix_stop_zones_h3", table_name="stop_zones")
    op.drop_table("stop_zones")
    op.drop_table("city_packs")
    op.drop_index("ix_devices_commute_zones_gin", table_name="anonymous_devices")
    op.drop_index("ix_devices_recent_h3_gin", table_name="anonymous_devices")
    op.drop_table("anonymous_devices")


def _create_anonymous_devices() -> None:
    op.create_table(
        "anonymous_devices",
        sa.Column("device_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("public_key_pem", sa.Text(), nullable=False),
        sa.Column("push_endpoint", sa.Text(), nullable=True),
        sa.Column("push_p256dh", sa.Text(), nullable=True),
        sa.Column("push_auth", sa.Text(), nullable=True),
        sa.Column("recent_h3_cells", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column("commute_zone_slugs", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column("quiet_hours_start", sa.String(length=5), nullable=False),
        sa.Column("quiet_hours_end", sa.String(length=5), nullable=False),
        sa.Column("timezone", sa.String(length=64), nullable=False),
        sa.Column("weekly_survey_cap", sa.Integer(), nullable=False),
        sa.Column("is_surveys_paused", sa.Boolean(), nullable=False),
        sa.Column("trust_score", sa.Float(), nullable=False),
        sa.Column("last_surveyed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("trust_score BETWEEN 0.1 AND 2.0", name="ck_device_trust_range"),
        sa.CheckConstraint("weekly_survey_cap BETWEEN 0 AND 14", name="ck_device_weekly_cap"),
    )
    op.create_index(
        "ix_devices_recent_h3_gin",
        "anonymous_devices",
        ["recent_h3_cells"],
        postgresql_using="gin",
    )
    op.create_index(
        "ix_devices_commute_zones_gin",
        "anonymous_devices",
        ["commute_zone_slugs"],
        postgresql_using="gin",
    )


def _create_city_packs() -> None:
    op.create_table(
        "city_packs",
        sa.Column("pack_id", sa.String(length=64), primary_key=True),
        sa.Column("version", sa.String(length=32), nullable=False),
        sa.Column("display_name", sa.String(length=128), nullable=False),
        sa.Column("currency_code", sa.String(length=3), nullable=False),
        sa.Column("currency_symbol", sa.String(length=4), nullable=False),
        sa.Column("timezone", sa.String(length=64), nullable=False),
        sa.Column(
            "bbox_geom",
            geoalchemy2.types.Geometry(geometry_type="POLYGON", srid=4326),
            nullable=False,
        ),
        sa.Column("metadata_json", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column(
            "compiled_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )


def _create_stop_zones() -> None:
    op.create_table(
        "stop_zones",
        sa.Column("stop_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "pack_id",
            sa.String(length=64),
            sa.ForeignKey("city_packs.pack_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("slug", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("aliases", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column("zone_name", sa.String(length=96), nullable=False),
        sa.Column("boarding_hint", sa.Text(), nullable=False),
        sa.Column(
            "centroid",
            geoalchemy2.types.Geometry(geometry_type="POINT", srid=4326),
            nullable=False,
        ),
        sa.Column("radius_meters", sa.Float(), nullable=False),
        sa.Column("h3_cell_res8", sa.String(length=20), nullable=False),
        sa.UniqueConstraint("pack_id", "slug", name="uq_stop_pack_slug"),
    )
    op.create_index("ix_stop_zones_h3", "stop_zones", ["h3_cell_res8"])


def _create_corridors() -> None:
    op.create_table(
        "corridors",
        *_corridor_primary_columns(),
        *_corridor_fare_columns(),
        sa.UniqueConstraint("pack_id", "slug", name="uq_corridor_pack_slug"),
        sa.CheckConstraint("off_peak_fare_min > 0", name="ck_corridor_off_peak_min_pos"),
        sa.CheckConstraint("peak_fare_max >= peak_fare_min", name="ck_corridor_peak_order"),
    )
    op.create_index("ix_corridors_h3_gin", "corridors", ["h3_cells_res8"], postgresql_using="gin")


def _corridor_primary_columns() -> tuple[sa.Column[object], ...]:
    return (
        sa.Column("corridor_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "pack_id",
            sa.String(length=64),
            sa.ForeignKey("city_packs.pack_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("slug", sa.String(length=96), nullable=False),
        sa.Column(
            "origin_stop_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("stop_zones.stop_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "destination_stop_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("stop_zones.stop_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("callout_label", sa.String(length=128), nullable=False),
        sa.Column("vehicle_modes", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column(
            "path_geom",
            geoalchemy2.types.Geometry(geometry_type="LINESTRING", srid=4326),
            nullable=False,
        ),
        sa.Column("h3_cells_res8", postgresql.ARRAY(sa.Text()), nullable=False),
    )


def _corridor_fare_columns() -> tuple[sa.Column[object], ...]:
    return (
        sa.Column("off_peak_fare_min", sa.Integer(), nullable=False),
        sa.Column("off_peak_fare_max", sa.Integer(), nullable=False),
        sa.Column("peak_fare_min", sa.Integer(), nullable=False),
        sa.Column("peak_fare_max", sa.Integer(), nullable=False),
        sa.Column("headway_minutes", sa.Integer(), nullable=False),
        sa.Column("estimated_minutes", sa.Integer(), nullable=False),
        sa.Column("confirmation_count", sa.Integer(), nullable=False),
        sa.Column("verification_status", sa.String(length=24), nullable=False),
        sa.Column("confidence_score", sa.Float(), nullable=False),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )


def _create_trip_submissions() -> None:
    op.create_table(
        "trip_submissions",
        sa.Column("submission_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("idempotency_key", sa.String(length=128), nullable=False, unique=True),
        sa.Column(
            "device_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "corridor_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("corridors.corridor_id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("origin_label", sa.String(length=128), nullable=False),
        sa.Column("destination_label", sa.String(length=128), nullable=False),
        sa.Column("vehicle_mode", sa.String(length=32), nullable=False),
        sa.Column("fare_amount", sa.Integer(), nullable=False),
        sa.Column("currency_code", sa.String(length=3), nullable=False),
        sa.Column("time_bucket", sa.String(length=24), nullable=False),
        sa.Column("condition", sa.String(length=32), nullable=False),
        sa.Column(
            "trimmed_geom",
            geoalchemy2.types.Geometry(geometry_type="LINESTRING", srid=4326),
            nullable=True,
        ),
        sa.Column("boarding_tip", sa.String(length=200), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("fare_amount > 0", name="ck_trip_fare_positive"),
    )


def _create_fare_questions() -> None:
    op.create_table(
        "fare_questions",
        sa.Column("question_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("idempotency_key", sa.String(length=128), nullable=False, unique=True),
        sa.Column(
            "asker_device_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "pack_id",
            sa.String(length=64),
            sa.ForeignKey("city_packs.pack_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("origin_label", sa.String(length=128), nullable=False),
        sa.Column("destination_label", sa.String(length=128), nullable=False),
        sa.Column("target_h3_cells", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("target_response_count", sa.Integer(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("analysis_json", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("asker_notified_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )
    op.create_index("ix_questions_status_expires", "fare_questions", ["status", "expires_at"])


def _create_survey_dispatches() -> None:
    op.create_table(
        "survey_dispatches",
        sa.Column("dispatch_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("survey_kind", sa.String(length=32), nullable=False),
        sa.Column(
            "question_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("fare_questions.question_id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column(
            "corridor_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("corridors.corridor_id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "target_device_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("prompt_payload_json", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("delivery_status", sa.String(length=24), nullable=False),
        sa.Column("answered_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )
    op.create_index(
        "ix_dispatches_device_status",
        "survey_dispatches",
        ["target_device_id", "delivery_status"],
    )


def _create_survey_responses() -> None:
    op.create_table(
        "survey_responses",
        sa.Column("response_id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "dispatch_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("survey_dispatches.dispatch_id", ondelete="CASCADE"),
            nullable=False,
            unique=True,
        ),
        sa.Column(
            "device_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("fare_amount", sa.Integer(), nullable=True),
        sa.Column("vehicle_mode", sa.String(length=32), nullable=True),
        sa.Column("condition", sa.String(length=32), nullable=False),
        sa.Column("landmark_tip", sa.String(length=200), nullable=True),
        sa.Column("is_skipped", sa.Boolean(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "is_skipped OR fare_amount > 0",
            name="ck_response_fare_positive_unless_skipped",
        ),
    )


def _create_push_outbox() -> None:
    op.create_table(
        "push_outbox",
        sa.Column("outbox_id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column(
            "device_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("anonymous_devices.device_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("payload_json", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("topic", sa.String(length=64), nullable=False),
        sa.Column("ttl_seconds", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("attempt_count", sa.Integer(), nullable=False),
        sa.Column(
            "next_attempt_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )
    op.create_index("ix_push_outbox_pending", "push_outbox", ["status", "next_attempt_at"])
