"""Add optional driver_callout on trip_submissions and clear hardcoded seeded callouts.

Revision ID: 0003_optional_driver_callout
Revises: 0002_unpriced_corridors
Create Date: 2026-12-15 23:28:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003_optional_driver_callout"
down_revision: str | Sequence[str] | None = "0002_unpriced_corridors"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Add nullable driver_callout column to trip_submissions and clear seeded callouts."""
    op.add_column(
        "trip_submissions",
        sa.Column("driver_callout", sa.String(length=128), nullable=True),
    )
    op.execute("UPDATE corridors SET callout_label = '' WHERE verification_status = 'seeded'")


def downgrade() -> None:
    """Drop driver_callout column from trip_submissions."""
    op.drop_column("trip_submissions", "driver_callout")
