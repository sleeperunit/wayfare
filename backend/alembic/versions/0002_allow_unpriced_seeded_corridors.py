"""Allow zero-fare unpriced seeded corridors until commuters report real prices.

Revision ID: 0002_unpriced_corridors
Revises: 0001_initial
Create Date: 2026-12-15 18:35:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0002_unpriced_corridors"
down_revision: str | Sequence[str] | None = "0001_initial"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Relax corridor minimum fare check constraint to >= 0 and clear seeded fares."""
    op.drop_constraint("ck_corridor_off_peak_min_pos", "corridors", type_="check")
    op.create_check_constraint(
        "ck_corridor_off_peak_min_pos",
        "corridors",
        "off_peak_fare_min >= 0",
    )
    op.execute(
        "UPDATE corridors "
        "SET off_peak_fare_min = 0, off_peak_fare_max = 0, "
        "peak_fare_min = 0, peak_fare_max = 0 "
        "WHERE verification_status = 'seeded'"
    )


def downgrade() -> None:
    """Restore positive minimum fare check constraint on corridors."""
    op.execute(
        "UPDATE corridors "
        "SET off_peak_fare_min = 100, off_peak_fare_max = 150, "
        "peak_fare_min = 150, peak_fare_max = 200 "
        "WHERE off_peak_fare_min <= 0"
    )
    op.drop_constraint("ck_corridor_off_peak_min_pos", "corridors", type_="check")
    op.create_check_constraint(
        "ck_corridor_off_peak_min_pos",
        "corridors",
        "off_peak_fare_min > 0",
    )
