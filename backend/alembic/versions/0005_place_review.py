"""Keep the mapped LGA separate from provider labels; stage proposed places privately."""

from alembic import op

revision = "0005_place_review"
down_revision = "0004_place_directory"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Leave existing directory rows readable while operator re-indexes the source files."""
    op.execute("ALTER TABLE directory_places ADD COLUMN district text NOT NULL DEFAULT ''")
    op.execute("""
        CREATE TABLE place_reports (
            report_id uuid PRIMARY KEY,
            device_id uuid NOT NULL REFERENCES anonymous_devices(device_id) ON DELETE CASCADE,
            idempotency_key varchar(128) NOT NULL,
            name varchar(128) NOT NULL,
            alternate_name varchar(128) NOT NULL,
            kind varchar(32) NOT NULL,
            latitude double precision NOT NULL CHECK (latitude BETWEEN 4 AND 14),
            longitude double precision NOT NULL CHECK (longitude BETWEEN 2.5 AND 15),
            created_at timestamptz NOT NULL DEFAULT now(),
            status text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','rejected')),
            UNIQUE (device_id, idempotency_key)
        )
    """)
    op.execute("CREATE INDEX ix_place_reports_queue ON place_reports (status, created_at)")


def downgrade() -> None:
    """Retain published records, dropping the private submission queue."""
    op.drop_table("place_reports")
    op.drop_column("directory_places", "district")
