"""Create the searchable Nigerian place directory and offline snapshot version.

Revision ID: 0004_place_directory
Revises: 0003_optional_driver_callout
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0004_place_directory"
down_revision: str | Sequence[str] | None = "0003_optional_driver_callout"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Index imported search keys and derive WGS84 points without importer-side geometry."""
    op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
    op.execute("""
        CREATE TABLE directory_places (
            id text PRIMARY KEY,
            name text NOT NULL,
            aliases text[] NOT NULL DEFAULT '{}',
            kind text NOT NULL,
            latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
            longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
            state text NOT NULL,
            locality text NOT NULL DEFAULT '',
            address text NOT NULL DEFAULT '',
            source text NOT NULL,
            attribution text NOT NULL DEFAULT '',
            search_text text NOT NULL,
            normalized_name text NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT now(),
            location geography(Point, 4326) GENERATED ALWAYS AS (
                ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
            ) STORED
        )
    """)
    _create_directory_indexes()
    op.execute("""
        CREATE TABLE directory_version (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            version bigint NOT NULL DEFAULT 0
        )
    """)
    op.execute("INSERT INTO directory_version DEFAULT VALUES")


def downgrade() -> None:
    """Drop directory-owned objects, retaining potentially shared extensions."""
    op.drop_table("directory_version")
    op.drop_table("directory_places")


def _create_directory_indexes() -> None:
    op.create_index("ix_directory_state_id", "directory_places", ["state", "id"])
    op.execute('CREATE INDEX ix_directory_name ON directory_places (normalized_name COLLATE "C")')
    op.execute("""
        CREATE INDEX ix_directory_search ON directory_places USING gin (search_text gin_trgm_ops)
    """)
    op.execute("CREATE INDEX ix_directory_location ON directory_places USING gist (location)")
