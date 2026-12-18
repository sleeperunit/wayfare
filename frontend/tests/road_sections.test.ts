import { afterEach, describe, expect, it, vi } from "vitest";
import { snapWaypointsToStreets } from "../src/api/road_snapper";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { accessLimit, mapSegments } from "../src/domain/road_sections";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";

const pin = { label: "Starting pin", longitude: 6.972364, latitude: 5.412527, nearestStopSlug: "" };
const start = [pin.longitude, pin.latitude] as const;
const end = [3.565154, 6.469806] as const;
const roadStart = [6.973195, 5.414207] as const;
const roadEnd = [3.566154, 6.469806] as const;
const turn = [5.123, 6.34] as const;
const pins = [start, end];
const destination = "Ajah Roundabout (Lagos)";

afterEach(() => vi.unstubAllGlobals());

describe("off-road access", () => {
  it("keeps the original endpoints, with a separate dashed gap at each end of the real road", () => {
    const roadSection = [roadStart, turn, roadEnd];
    const [route] = findOfflineItineraries(BUNDLED_CITY_PACKS, pin.label, destination, { originPin: pin, roadSection });
    const leg = route!.legs[0]!;
    expect(leg.coordinates).toEqual(pins);
    expect(leg.hasRoadPreview).toBe(false);
    expect(mapSegments(leg)).toEqual([
      { coordinates: [start, roadStart], approximate: true },
      { coordinates: roadSection, approximate: false },
      { coordinates: [roadEnd, end], approximate: true },
    ]);
    expect(mapSegments({ ...leg, roadSection: [roadStart, turn, end] })).toEqual([
      { coordinates: [start, roadStart], approximate: true },
      { coordinates: [roadStart, turn, end], approximate: false },
    ]);
  });

  it("never turns an unsupported straight-line estimate into driving geometry", () => {
    const [route] = findOfflineItineraries(BUNDLED_CITY_PACKS, pin.label, destination, { originPin: pin });
    const leg = route!.legs[0]!;
    expect(mapSegments(leg)).toEqual([]);
    expect(mapSegments({ ...leg, corridorSlug: "community-trace" })).toEqual([{ coordinates: pins, approximate: false }]);
    expect(mapSegments({ ...leg, legKind: "walk_transfer" })).toEqual([{ coordinates: pins, approximate: true }]);
  });

  it("rejects reversed, remote and malformed provider sections before caching a display-only match", async () => {
    const section = [roadStart, turn, end];
    const request = vi.fn();
    for (const path of [[end, turn, roadStart], [[6.98, 5.41], end], [roadStart, null, end], section]) {
      request.mockResolvedValueOnce(Response.json({
        coordinates: pins, snapped_to_roads: false, failure_reason: "no_segment", road_section: path,
      }));
    }
    vi.stubGlobal("fetch", request);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await snapWaypointsToStreets(pins, undefined, "display")).toEqual({ didSnap: false, coordinates: pins });
    }
    const display = await snapWaypointsToStreets(pins, undefined, "display");
    expect(display).toMatchObject({ didSnap: false, coordinates: pins, roadSection: section, unmatchedWaypoint: 0 });
    expect(await snapWaypointsToStreets(pins, undefined, "display")).toEqual(display);
    expect(request).toHaveBeenCalledTimes(4);
    request.mockResolvedValueOnce(Response.json({ coordinates: section, snapped_to_roads: true }));
    expect(await snapWaypointsToStreets(pins)).toEqual({ didSnap: false, coordinates: pins });
    expect(request).toHaveBeenCalledTimes(5);
    expect(JSON.parse(request.mock.lastCall?.[1].body)).not.toHaveProperty("include_road_section");
  });

  it("bounds access by trip distance, and never allows it on multi-stop traces", () => {
    expect(accessLimit(pins)).toBe(250);
    expect(accessLimit([start, [start[0] + 0.01, start[1]]])).toBe(110);
    expect(accessLimit([start, turn, end])).toBe(25);
  });
});
