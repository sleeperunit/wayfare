"""Pure geospatial distance, bearing, and GPX parsing helpers."""

from __future__ import annotations

import math
import xml.etree.ElementTree as xml_tree
from collections.abc import Sequence
from datetime import UTC, datetime

from wayfare.domain.exceptions import InvalidTraceError
from wayfare.domain.models import CoordinatePair, TracePoint

EARTH_RADIUS_METERS = 6_371_000.0
MAX_GPX_BYTES = 2_000_000
MAX_GPX_POINTS = 5_000


def haversine_meters(
    origin_lat: float,
    origin_lon: float,
    target_lat: float,
    target_lon: float,
) -> float:
    """Compute great-circle distance in meters between two WGS84 coordinates.

    Args:
        origin_lat: Starting latitude in decimal degrees.
        origin_lon: Starting longitude in decimal degrees.
        target_lat: Ending latitude in decimal degrees.
        target_lon: Ending longitude in decimal degrees.

    Returns:
        Distance in meters along the Earth surface.
    """
    phi_origin = math.radians(origin_lat)
    phi_target = math.radians(target_lat)
    delta_phi = math.radians(target_lat - origin_lat)
    delta_lambda = math.radians(target_lon - origin_lon)
    half_chord = (
        math.sin(delta_phi / 2.0) ** 2
        + math.cos(phi_origin) * math.cos(phi_target) * math.sin(delta_lambda / 2.0) ** 2
    )
    central_angle = 2.0 * math.atan2(math.sqrt(half_chord), math.sqrt(max(0.0, 1.0 - half_chord)))
    return EARTH_RADIUS_METERS * central_angle


def compute_bearing_degrees(
    origin_lat: float,
    origin_lon: float,
    target_lat: float,
    target_lon: float,
) -> float:
    """Compute initial forward azimuth bearing in degrees [0, 360).

    Args:
        origin_lat: Origin latitude in degrees.
        origin_lon: Origin longitude in degrees.
        target_lat: Destination latitude in degrees.
        target_lon: Destination longitude in degrees.

    Returns:
        Clockwise bearing from true north in degrees.
    """
    phi_origin = math.radians(origin_lat)
    phi_target = math.radians(target_lat)
    delta_lambda = math.radians(target_lon - origin_lon)
    east_component = math.sin(delta_lambda) * math.cos(phi_target)
    north_component = math.cos(phi_origin) * math.sin(phi_target) - math.sin(phi_origin) * math.cos(
        phi_target
    ) * math.cos(delta_lambda)
    raw_degrees = math.degrees(math.atan2(east_component, north_component))
    return (raw_degrees + 360.0) % 360.0


def compute_waypoint_bearings(waypoints: Sequence[CoordinatePair]) -> list[int]:
    """Estimate each ordered stop's compass bearing from its neighboring points."""
    bearings: list[int] = []
    last_index = len(waypoints) - 1
    for index in range(len(waypoints)):
        start_lon, start_lat = waypoints[max(0, index - 1)]
        end_lon, end_lat = waypoints[min(last_index, index + 1)]
        bearing = compute_bearing_degrees(start_lat, start_lon, end_lat, end_lon)
        bearings.append(round(bearing) % 360)
    return bearings


def angular_difference_degrees(first_angle: float, second_angle: float) -> float:
    """Return smallest unsigned angular difference between two headings in degrees."""
    raw_diff = abs(first_angle - second_angle) % 360.0
    return 360.0 - raw_diff if raw_diff > 180.0 else raw_diff


def polyline_length_meters(coordinates: Sequence[CoordinatePair]) -> float:
    """Compute total length in meters of an ordered (longitude, latitude) polyline."""
    if len(coordinates) < 2:
        return 0.0
    total_meters = 0.0
    for idx in range(1, len(coordinates)):
        prev_lon, prev_lat = coordinates[idx - 1]
        curr_lon, curr_lat = coordinates[idx]
        total_meters += haversine_meters(prev_lat, prev_lon, curr_lat, curr_lon)
    return total_meters


def parse_gpx_tracks(
    raw_xml: str,
    fallback_timestamp: datetime | None = None,
) -> list[list[TracePoint]]:
    """Parse GPX 1.1 XML tracks into lists of TracePoint records.

    Args:
        raw_xml: Raw GPX XML string.
        fallback_timestamp: Base UTC time used when trkpt lacks a <time> element.

    Returns:
        List of parsed track point sequences.

    Raises:
        InvalidTraceError: If payload is oversized, malformed XML, or exceeds point cap.
    """
    if len(raw_xml.encode("utf-8")) > MAX_GPX_BYTES:
        raise InvalidTraceError("GPX payload exceeds 2 MB size limit")
    root_element = _parse_xml_root(raw_xml)
    base_time = fallback_timestamp or datetime.now(UTC)
    parsed_tracks: list[list[TracePoint]] = []
    total_points = 0
    for track_element in root_element.iter():
        if _local_tag(track_element.tag) != "trk":
            continue
        track_points = _extract_track_points(track_element, base_time, total_points)
        total_points += len(track_points)
        if track_points:
            parsed_tracks.append(track_points)
    return parsed_tracks


def _parse_xml_root(raw_xml: str) -> xml_tree.Element:
    if "<!ENTITY" in raw_xml.upper() or "<!DOCTYPE" in raw_xml.upper():
        raise InvalidTraceError("GPX XML DOCTYPE/ENTITY declarations are not permitted")
    try:
        return xml_tree.fromstring(raw_xml)
    except xml_tree.ParseError as parse_error:
        raise InvalidTraceError("Malformed GPX XML document") from parse_error


def _extract_track_points(
    track_element: xml_tree.Element,
    base_time: datetime,
    offset_count: int,
) -> list[TracePoint]:
    collected: list[TracePoint] = []
    for child in track_element.iter():
        if _local_tag(child.tag) != "trkpt":
            continue
        if offset_count + len(collected) >= MAX_GPX_POINTS:
            raise InvalidTraceError("GPX trace exceeds maximum 5000 points")
        collected.append(_build_trace_point(child, base_time, offset_count + len(collected)))
    return collected


def _build_trace_point(
    point_element: xml_tree.Element,
    base_time: datetime,
    sequence_index: int,
) -> TracePoint:
    lat_text = point_element.attrib.get("lat")
    lon_text = point_element.attrib.get("lon")
    if lat_text is None or lon_text is None:
        raise InvalidTraceError("GPX track point missing lat/lon attributes")
    latitude = float(lat_text)
    longitude = float(lon_text)
    if not (-90.0 <= latitude <= 90.0 and -180.0 <= longitude <= 180.0):
        raise InvalidTraceError("GPX coordinates out of WGS84 range")
    recorded_at = _parse_point_time(point_element, base_time, sequence_index)
    accuracy_meters = _parse_hdop_meters(point_element)
    return TracePoint(
        latitude=latitude,
        longitude=longitude,
        recorded_at=recorded_at,
        accuracy_meters=accuracy_meters,
    )


def _parse_point_time(
    point_element: xml_tree.Element,
    base_time: datetime,
    sequence_index: int,
) -> datetime:
    for child in point_element:
        if _local_tag(child.tag) == "time" and child.text:
            iso_text = child.text.strip().replace("Z", "+00:00")
            parsed_time = datetime.fromisoformat(iso_text)
            return parsed_time if parsed_time.tzinfo else parsed_time.replace(tzinfo=UTC)
    return datetime.fromtimestamp(base_time.timestamp() + sequence_index * 10, tz=UTC)


def _parse_hdop_meters(point_element: xml_tree.Element) -> float:
    for child in point_element:
        if _local_tag(child.tag) == "hdop" and child.text:
            return max(3.0, float(child.text.strip()) * 5.0)
    return 10.0


def _local_tag(qualified_tag: str) -> str:
    return qualified_tag.rsplit("}", 1)[-1]
