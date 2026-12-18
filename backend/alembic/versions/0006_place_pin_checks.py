"""Flag distant Overture pins without treating metro and LGA names as equivalent."""

from alembic import op

revision = "0006_place_pin_checks"
down_revision = "0005_place_review"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Precompute outliers for both online and offline results, including existing imports."""
    # A median resists bad coordinates. Small samples and common provider default
    # points aren't evidence of a city centre. This is a prompt, never a correction.
    op.execute("""
        CREATE MATERIALIZED VIEW directory_pin_checks AS
        WITH centres AS (
            SELECT lower(locality) AS city,
                ST_SetSRID(ST_MakePoint(
                    percentile_cont(0.5) WITHIN GROUP (ORDER BY longitude),
                    percentile_cont(0.5) WITHIN GROUP (ORDER BY latitude)
                ), 4326)::geography AS centre
            FROM directory_places
            WHERE source = 'overture' AND locality <> ''
            GROUP BY lower(locality)
            HAVING count(DISTINCT (longitude, latitude)) >= 20
        )
        SELECT place.id FROM directory_places AS place
        JOIN centres ON centres.city = lower(place.locality)
        WHERE place.source = 'overture' AND NOT ST_DWithin(place.location, centres.centre, 30000)
    """)
    op.execute("CREATE UNIQUE INDEX ix_directory_pin_checks ON directory_pin_checks (id)")
    op.execute("UPDATE directory_version SET version = version + 1 WHERE version > 0")


def downgrade() -> None:
    """Discard derived warnings without modifying source coordinates."""
    op.execute("DROP MATERIALIZED VIEW directory_pin_checks")
    op.execute("UPDATE directory_version SET version = version + 1 WHERE version > 0")
