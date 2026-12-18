"""Private, idempotent landmark reports and operator-only moderation."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from wayfare.domain.exceptions import WayfareDomainError
from wayfare.domain.places import Place
from wayfare.infrastructure.directory_import import index_record
from wayfare.infrastructure.place_sources import Boundaries, PlaceExtract, SourcePlace


@dataclass(frozen=True, slots=True)
class Proposal:
    """Coordinates and public labels explicitly proposed by a contributor."""

    name: str
    alternate_name: str
    kind: str
    latitude: float
    longitude: float


class ReportConflict(WayfareDomainError):
    """The same request identity was reused with a different pin or name."""

    http_status = 409
    error_code = "PLACE_REPORT_CONFLICT"


async def submit_report(
    session: AsyncSession, device_id: UUID, key: str, proposal: Proposal
) -> UUID:
    """Queue a proposal once per device and request key, without publishing a stop."""
    params = {**asdict(proposal), "device": device_id, "key": key, "report": uuid4()}
    statement = text("""
        INSERT INTO place_reports AS prior
            (report_id, device_id, idempotency_key, name, alternate_name, kind, latitude, longitude)
        VALUES (:report, :device, :key, :name, :alternate_name, :kind, :latitude, :longitude)
        ON CONFLICT (device_id, idempotency_key) DO UPDATE SET name = prior.name
        WHERE (prior.name, prior.alternate_name, prior.kind, prior.latitude, prior.longitude)
            = (excluded.name, excluded.alternate_name, excluded.kind,
               excluded.latitude, excluded.longitude)
        RETURNING report_id
    """)
    report_id = (await session.execute(statement, params)).scalar_one_or_none()
    if report_id is None:
        raise ReportConflict("This request key already identifies a different place")
    return UUID(str(report_id))


async def pending_reports(session: AsyncSession) -> list[dict[str, object]]:
    """Return the oldest unreviewed submissions, without exposing device identity."""
    rows = await session.execute(
        text("""
        SELECT report_id, name, alternate_name, kind, latitude, longitude, created_at
        FROM place_reports WHERE status = 'pending' ORDER BY created_at, report_id LIMIT 100
    """)
    )
    return [dict(row) for row in rows.mappings()]


async def review_report(
    session: AsyncSession, report_id: UUID, *, approve_with: tuple[Boundaries, Boundaries] | None
) -> None:
    """Reject a proposal, or publish one reviewed location atomically with the new version."""
    status = "approved" if approve_with else "rejected"
    statement = text("""
        UPDATE place_reports SET status = :status
        WHERE report_id = :report AND status = 'pending'
        RETURNING name, alternate_name, kind, latitude, longitude
    """)
    changed = await session.execute(statement, {"report": report_id, "status": status})
    row = changed.mappings().one_or_none()
    if row is None:
        raise ValueError("Report does not exist or has already been reviewed")
    if approve_with is None:
        return
    proposal = Proposal(**row)
    record = SourcePlace(
        id=str(report_id),
        name=proposal.name,
        kind=proposal.kind,
        aliases=[proposal.alternate_name] if proposal.alternate_name else [],
        latitude=proposal.latitude,
        longitude=proposal.longitude,
        attribution="Wayfare community",
    )
    place = PlaceExtract("community", (), *approve_with).locate(record)
    if place is None:
        raise ValueError("Cannot publish a place outside Nigerian state boundaries")
    await _publish_report(session, place)


async def _publish_report(session: AsyncSession, place: Place) -> None:
    await session.execute(text("UPDATE directory_version SET version = version + 1"))
    statement = text("""
        INSERT INTO directory_places (
            id, name, aliases, kind, latitude, longitude, state, locality, district,
            address, source, attribution, normalized_name, search_text
        ) VALUES (
            :id, :name, :aliases, :kind, :latitude, :longitude, :state, :locality, :district,
            :address, :source, :attribution, :normalized_name, :search_text
        )
    """)
    await session.execute(statement, index_record(place))
