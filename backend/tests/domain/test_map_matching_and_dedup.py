"""Tests for noisy GPS map-matching, directional dedup, and DBSCAN stop clustering."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

from wayfare.domain.corridor_dedup import match_or_merge_corridor
from wayfare.domain.geometry_utils import haversine_meters, parse_gpx_tracks, polyline_length_meters
from wayfare.domain.map_matching import CorridorGeometry, LocalCorridorMatcher
from wayfare.domain.models import CorridorMatchCandidate, TracePoint
from wayfare.domain.privacy_trimmer import sanitize_and_trim_trace
from wayfare.domain.stop_clustering import cluster_dwell_stops

_PACKS_DIR = Path(__file__).resolve().parents[3] / "packs"


def _load_ph_corridor_geometries() -> list[CorridorGeometry]:
    pack_payload = json.loads((_PACKS_DIR / "ng-rivers-ph.json").read_text(encoding="utf-8"))
    return [
        CorridorGeometry(
            corridor_slug=str(entry["slug"]),
            coordinates=tuple((float(pair[0]), float(pair[1])) for pair in entry["coordinates"]),
        )
        for entry in pack_payload["seed_corridors"]
    ]


def test_should_snap_noisy_choba_gpx_trace_to_forward_corridor() -> None:
    # Arrange
    gpx_tracks = parse_gpx_tracks((_PACKS_DIR / "samples" / "ph_noisy_rides.gpx").read_text())
    cleaned = sanitize_and_trim_trace(gpx_tracks[0])
    geometries = _load_ph_corridor_geometries()

    # Act
    snapped = LocalCorridorMatcher().match_trace(cleaned.points, geometries)

    # Assert
    assert snapped.matched_corridor_slug == "ph-choba-rumuokoro"
    assert snapped.snapped_ratio >= 0.75
    assert snapped.mean_offset_meters < 80.0
    assert len(snapped.h3_cells_res8) >= 2


def test_should_leave_trace_unmatched_when_only_return_geometry_is_available() -> None:
    recorded_at = datetime(2026, 12, 14, 8, 0, tzinfo=UTC)
    forward = [TracePoint(5.0, 7.0, recorded_at), TracePoint(5.0, 7.01, recorded_at)]
    inbound = CorridorGeometry("return", ((7.01, 5.0), (7.005, 5.0001), (7.0, 5.0)))

    snapped = LocalCorridorMatcher().match_trace(forward, [inbound])

    assert snapped.matched_corridor_slug is None
    assert snapped.snapped_coordinates == ((7.0, 5.0), (7.01, 5.0))


def test_should_keep_opposite_direction_corridors_separate_during_dedup() -> None:
    # Arrange
    geometries = _load_ph_corridor_geometries()
    forward = next(
        corridor_geom
        for corridor_geom in geometries
        if corridor_geom.corridor_slug == "ph-choba-rumuokoro"
    )
    reverse = next(
        corridor_geom
        for corridor_geom in geometries
        if corridor_geom.corridor_slug == "ph-rumuokoro-choba"
    )
    base_time = datetime(2026, 12, 14, 8, 0, tzinfo=UTC)
    forward_points = [
        TracePoint(
            latitude=coord[1],
            longitude=coord[0],
            recorded_at=base_time + timedelta(minutes=step_index * 4),
        )
        for step_index, coord in enumerate(forward.coordinates)
    ]
    snapped_forward = LocalCorridorMatcher().match_trace(forward_points, [forward])
    reverse_only_candidate = CorridorMatchCandidate(
        corridor_slug=reverse.corridor_slug,
        h3_cells_res8=frozenset(snapped_forward.h3_cells_res8),
        start_coordinate=reverse.coordinates[0],
        end_coordinate=reverse.coordinates[-1],
        distinct_device_count=2,
    )
    same_dir_candidate = CorridorMatchCandidate(
        corridor_slug=forward.corridor_slug,
        h3_cells_res8=frozenset(snapped_forward.h3_cells_res8),
        start_coordinate=forward.coordinates[0],
        end_coordinate=forward.coordinates[-1],
        distinct_device_count=2,
    )

    # Act
    reverse_decision = match_or_merge_corridor(snapped_forward, [reverse_only_candidate])
    forward_decision = match_or_merge_corridor(snapped_forward, [same_dir_candidate])

    # Assert
    assert reverse_decision.matched_corridor_slug is None
    assert forward_decision.matched_corridor_slug == "ph-choba-rumuokoro"
    assert forward_decision.should_promote_verified is True
    assert forward_decision.updated_distinct_device_count == 3


def test_should_cluster_dwell_stops_into_boarding_zones_via_dbscan() -> None:
    # Arrange
    base_time = datetime(2026, 12, 14, 9, 0, tzinfo=UTC)
    dwell_points = [
        TracePoint(4.86690, 6.99980, base_time),
        TracePoint(4.86695, 6.99984, base_time + timedelta(seconds=20)),
        TracePoint(4.86688, 6.99979, base_time + timedelta(seconds=40)),
        TracePoint(4.81180, 7.00560, base_time + timedelta(minutes=15)),
        TracePoint(4.81184, 7.00563, base_time + timedelta(minutes=15, seconds=25)),
        TracePoint(4.95000, 7.12000, base_time + timedelta(minutes=45)),
    ]

    # Act
    clusters = cluster_dwell_stops(dwell_points, epsilon_meters=85.0, min_samples=2)

    # Assert
    assert len(clusters) == 2
    assert clusters[0].sample_count == 3
    assert clusters[1].sample_count == 2


def test_should_have_road_aligned_polylines_and_pinned_stops_across_all_packs() -> None:
    for pack_path in sorted(_PACKS_DIR.glob("*.json")):
        pack_data = json.loads(pack_path.read_text(encoding="utf-8"))
        stops = {
            lm["slug"]: (float(lm["longitude"]), float(lm["latitude"]))
            for lm in pack_data["landmarks"]
        }
        for corr in pack_data["seed_corridors"]:
            coords = [(float(pt[0]), float(pt[1])) for pt in corr["coordinates"]]
            assert len(coords) >= 5, f"{corr['slug']} has too few road vertices"
            orig_lon, orig_lat = stops[corr["origin_slug"]]
            dest_lon, dest_lat = stops[corr["destination_slug"]]
            crow_meters = haversine_meters(orig_lat, orig_lon, dest_lat, dest_lon)
            road_meters = polyline_length_meters(coords)
            detour_ratio = road_meters / max(1.0, crow_meters)
            assert detour_ratio <= 2.30, (
                f"{corr['slug']} has non-optimal detour {detour_ratio:.2f}x"
            )
            assert haversine_meters(orig_lat, orig_lon, coords[0][1], coords[0][0]) <= 25.0
            assert haversine_meters(dest_lat, dest_lon, coords[-1][1], coords[-1][0]) <= 25.0
            interior = iter(coords[1:-1])
            for mid_slug in corr["intermediate_stop_slugs"]:
                mid_lon, mid_lat = stops[mid_slug]
                assert any(
                    haversine_meters(mid_lat, mid_lon, pt_lat, pt_lon) <= 25.0
                    for pt_lon, pt_lat in interior
                ), f"{mid_slug} missing or out of order on {corr['slug']}"
