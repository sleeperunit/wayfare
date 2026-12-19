import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useTraceEditor } from "../src/components/useTraceEditor";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { tracePath } from "../src/domain/route_trace";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";

const trip = findOfflineItineraries(BUNDLED_CITY_PACKS, "Waterlines", "Rumuokoro")[0]!;
const coordinates = Array.from({ length: 501 }, (_, index) => [
  7 + index / 10_000, index === 131 ? 4.92 : 4.85 + Math.sin(index / 3) / 100,
] as const);
const traced = { ...trip.legs[0]!, coordinates, roadWaypoints: undefined };
const end = [7.06, 4.85] as const;

describe("trace point limits", () => {
  it.each([[true, 60], [false, 122]] as const)("preserves turns in order when snap is %s", (snap, maxPoints) => {
    const points = tracePath(traced, [], end, snap);
    expect(points.length).toBeLessThanOrEqual(maxPoints);
    expect(points[0]).toEqual(coordinates[0]);
    expect(points.at(-1)).toEqual(end);
    expect(points).toContainEqual(coordinates[131]);
    expect(points).toEqual([...points].sort((first, second) => first[0] - second[0]));
    expect(tracePath(traced, [coordinates[27]!], end, snap)).toEqual([coordinates[0], coordinates[27], end]);
  });

  it("does not promote an access gap or inferred route into snapped anchors", () => {
    const partial = { ...traced, corridorSlug: null, roadSection: coordinates.slice(2, -2) };
    expect(tracePath(partial, [], end, true)).toEqual([coordinates[0], end]);
  });

  it("limits explicit waypoints without silently truncating a longer manual draft on snap toggle", () => {
    const { result } = renderHook(() => useTraceEditor({
      routeKey: "waterlines-rumuokoro", legs: [traced], corridors: [], isOnline: true, onSave: vi.fn(),
    }));
    act(() => result.current.toggle());
    act(() => coordinates.slice(1, 60).forEach((point) => result.current.add(point)));
    expect(result.current.waypoints).toHaveLength(58);
    act(() => result.current.toggleSnap());
    act(() => coordinates.slice(59, 122).forEach((point) => result.current.add(point)));
    expect(result.current.canToggleSnap).toBe(false);
    expect(result.current.waypoints).toHaveLength(120);
    expect(result.current.preview.coordinates).toHaveLength(122);
  });
});
