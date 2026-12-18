import { afterEach, describe, expect, it, vi } from "vitest";
import { searchNearbyMapPlaces } from "../src/api/geocoder";
import { fareEndpoints, resolveSearchPins } from "../src/api/route_endpoints";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import { NIGERIA_STATES } from "../src/packs/nigeria_states";
import type { RouteSelection } from "../src/storage/route_selection";

const stops = BUNDLED_CITY_PACKS.flatMap((pack) => pack.stops);
const lagos = NIGERIA_STATES.find((state) => state.code === "lagos")!;
const route: RouteSelection = {
  originQuery: "Badagry", destinationQuery: "Waterlines Junction", originPin: null, destinationPin: null,
};

afterEach(() => vi.unstubAllGlobals());

describe("Nigerian map places", () => {
  it("searches without saved stops, biases toward the chosen state and keeps distinct branches", async () => {
    const request = respondWith([
      place("Market Road", 3.38), place("Market", 3.41), place("Market", 3.4101),
      place("Market", 3.43), place("Market", 3.43, "BJ"), place("Market", -45),
    ]);
    const matches = await searchNearbyMapPlaces("Market", [], undefined, lagos);
    const url = new URL(request.mock.calls[0]![0]);
    expect(url.searchParams.get("countrycode")).toBe("NG");
    expect(url.searchParams.get("lat")).toBe(String(lagos.centerLat));
    expect(url.searchParams.get("lon")).toBe(String(lagos.centerLon));
    expect(matches.map((match) => match.longitude)).toEqual([3.41, 3.43, 3.38]);
    expect(matches[0]?.areaHint).toContain("Yaba, Lagos");
    expect(matches[0]?.nearestStop).toBeNull();
    await searchNearbyMapPlaces("Market", stops, undefined, lagos);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not turn a weak or ambiguous place into the first search result", async () => {
    respondWith([place("Main Park", 3.38), place("Main Park", 3.52)]);
    for (const originQuery of ["Main Park", "Main Par"]) {
      const resolved = await resolveSearchPins({ ...route, originQuery }, stops, new AbortController().signal);
      expect(resolved.route.originPin).toBeNull();
      expect(resolved.hint).toContain("Choose a specific result");
      expect(fareEndpoints(resolved.route, stops, null).question).toBeNull();
    }
  });

  it("uses a unique landmark's own pin without a fictitious connection to a faraway hub", async () => {
    respondWith([place("Badagry", 2.88)]);
    const resolved = await resolveSearchPins(route, stops, new AbortController().signal);
    expect(resolved.route.originPin?.nearestStopSlug).toBe("");
    const [trip] = findOfflineItineraries(BUNDLED_CITY_PACKS, route.originQuery, route.destinationQuery, resolved.route);
    expect(trip?.strategyLabel).toBe("Estimated route");
    expect(trip?.legs[0]?.coordinates[0]).toEqual([2.88, 6.51]);
    const targets = fareEndpoints(resolved.route, stops, trip!);
    expect(targets.prefill.originCoords).toEqual([2.88, 6.51]);
    expect(targets.question?.target_zone_slugs).toEqual(["waterlines"]);
  });

  it("preserves chosen coordinates even when both pins share a saved stop's name", () => {
    const label = "Waterlines Junction";
    const originPin = { label, latitude: 6.51, longitude: 3.42, nearestStopSlug: "waterlines" };
    const destinationPin = { ...originPin, longitude: 3.45, nearestStopSlug: "" };
    const [trip] = findOfflineItineraries([], label, label, { originPin, destinationPin });
    expect(trip?.legs[0]?.coordinates).toEqual([[3.42, 6.51], [3.45, 6.51]]);
    const [withPacks] = findOfflineItineraries(BUNDLED_CITY_PACKS, label, label, { originPin, destinationPin });
    expect(withPacks).toEqual(trip);
  });

  it("distinguishes provider errors from an empty search without calling another provider", async () => {
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", request);
    const result = await resolveSearchPins({ ...route, originQuery: "Eke Market" }, stops, new AbortController().signal);
    expect(result.hint).toContain("unavailable");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

function place(name: string, longitude: number, countrycode = "NG") {
  return {
    geometry: { coordinates: [longitude, 6.51] },
    properties: { name, district: "Yaba", state: "Lagos", countrycode },
  };
}

function respondWith(features: ReturnType<typeof place>[]) {
  const request = vi.fn(async (_url: string) => Response.json({ features }));
  vi.stubGlobal("fetch", request);
  return request;
}
