import { afterEach, describe, expect, it, vi } from "vitest";
import { searchNearbyMapPlaces } from "../src/api/geocoder";
import { fareEndpoints, resolveSearchPins } from "../src/api/route_endpoints";
import type { DirectoryPlace } from "../src/domain/directory_places";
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
  it("biases the directory only by the selected region and skips Photon for dense results", async () => {
    const request = respondWith([
      place("Market Road", 3.38), place("Market", 3.41), place("Market", 3.4101), place("Market", 3.43),
      place("Market", -45),
    ]);
    const matches = await searchNearbyMapPlaces(" Market ", [], undefined, lagos);
    const url = new URL(request.mock.calls[0]![0], location.href);
    expect(url.pathname).toBe("/api/v1/places/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "Market", limit: "10", state: "lagos", lat: String(lagos.centerLat), lon: String(lagos.centerLon),
    });
    expect(matches.map((match) => match.longitude)).toEqual([3.41, 3.43, 3.38]);
    expect(matches[0]?.areaHint).toContain("Yaba, Lagos");
    expect(matches[0]?.nearestStop).toBeNull();
    await searchNearbyMapPlaces("Market", stops, undefined, lagos);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("supplements sparse results, preferring directory pins and credits but keeping distant branches", async () => {
    const request = respondWith([place("Stadium Gate", 3.38), place("Stadium", 3.41)], [
      photon("Stadium", 3.4101), photon("Stadium", 3.43), photon("Stadium", 3.51, "BJ"), photon("Stadium", -45),
    ]);
    const matches = await searchNearbyMapPlaces("Stadium", []);
    expect(matches.map((match) => match.longitude)).toEqual([3.41, 3.43, 3.38]);
    expect(matches[0]).toMatchObject({ attribution: "Overture Maps", areaHint: "park · 2 First St, Yaba, Lagos" });
    expect(matches[1]?.attribution).toContain("OpenStreetMap");
    const [directory, fallback] = request.mock.calls.map(([url]) => new URL(url, location.href));
    expect(Object.fromEntries(directory!.searchParams)).toEqual({ q: "Stadium", limit: "10" });
    expect(Object.fromEntries(fallback!.searchParams)).toEqual({ q: "Stadium", limit: "10", countrycode: "NG" });
  });

  it.each([404, 503, 200])("supports legacy or unavailable servers (%i) via Photon", async (status) => {
    const query = `Library ${status}`;
    const request = vi.fn(async (url: string) => url.includes("/places/search?")
      ? Response.json([], { status }) : Response.json({ features: [photon(query, 3.53)] }));
    vi.stubGlobal("fetch", request);
    const matches = await searchNearbyMapPlaces(query, [], undefined, lagos);
    expect(matches[0]?.label).toBe(query);
    const fallback = new URL(request.mock.calls[1]![0]);
    expect(fallback.searchParams.get("lat")).toBe(String(lagos.centerLat));
    expect(fallback.searchParams.get("lon")).toBe(String(lagos.centerLon));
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

  it("requires a choice when a directory alias and a distant Photon label both match exactly", async () => {
    respondWith([{ ...place("Central Bus Terminal", 3.38), aliases: ["City Park"] }], [photon("City Park", 3.45)]);
    const resolved = await resolveSearchPins({ ...route, originQuery: "City Park" }, stops, new AbortController().signal);
    expect(resolved.route.originPin).toBeNull();
    expect(resolved.hint).toContain("Choose a specific result");
  });

  it("does not treat a city and its differently named LGA as a pin conflict", async () => {
    const originQuery = "Palm Avenue Nursery";
    respondWith([{
      ...place(originQuery, 3.35), locality: "Lagos", district: "Ikeja", needs_pin_check: false,
    }]);
    const [nursery] = await searchNearbyMapPlaces(originQuery, stops);
    expect(nursery?.areaHint).toContain("Ikeja");
    expect(nursery?.areaHint).not.toContain("Check pin");
    const resolved = await resolveSearchPins({ ...route, originQuery }, stops, new AbortController().signal);
    expect(resolved.route.originPin?.label).toBe(originQuery);
  });

  it("requires explicit selection for a pin far outside the listed city", async () => {
    const originQuery = "New Era International School";
    respondWith([{
      ...place(originQuery, 7.23722), latitude: 4.90667, locality: "Umuahia", district: "Ukwa West", state: "abia",
      needs_pin_check: true,
    }]);
    const [school] = await searchNearbyMapPlaces(originQuery, stops);
    expect(school?.areaHint).toContain("Pin: Ukwa West, Abia");
    const resolved = await resolveSearchPins({ ...route, originQuery }, stops, new AbortController().signal);
    expect(resolved.route.originPin).toBeNull();
    expect(resolved.hint).toContain("Check the location");
  });

  it("labels historical schools, requires selection and prefers a current nearby record", async () => {
    const originQuery = "Ward Primary School";
    const historical = { ...place(originQuery, 3.38), source: "grid3", id: "grid3:ward", kind: "school" };
    respondWith([historical]);
    const [school] = await searchNearbyMapPlaces(originQuery, stops);
    expect(school?.areaHint).toContain("2020 listing");
    const resolved = await resolveSearchPins({ ...route, originQuery }, stops, new AbortController().signal);
    expect(resolved.hint).toContain("listed in 2020");
    expect(resolved.route.originPin).toBeNull();
    respondWith([historical, { ...place(originQuery, 3.3801), source: "osm", id: "osm:ward" }]);
    const nearby = await searchNearbyMapPlaces("Ward Primary", stops);
    expect(nearby.map((match) => match.id)).toEqual(["osm:ward"]);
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

  it("distinguishes provider errors from an empty search and keeps results when Photon fails", async () => {
    const signal = new AbortController().signal;
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", request);
    const result = await resolveSearchPins({ ...route, originQuery: "Eke Market" }, stops, signal);
    expect(result.hint).toContain("unavailable");
    expect(request).toHaveBeenCalledTimes(2);
    request.mockResolvedValueOnce(Response.json({ places: [place("Eke Market", 3.47)] }));
    expect(await searchNearbyMapPlaces("Eke Market", stops)).toHaveLength(1);
    respondWith([]);
    const empty = await resolveSearchPins({ ...route, originQuery: "NoSuchGate" }, stops, signal);
    expect(empty.hint).toContain("No match");
  });

  it("never starts fallback or caches a late directory response after cancellation", async () => {
    const controller = new AbortController();
    const request = respondWith([place("Quay", 3.42)]);
    const pending = searchNearbyMapPlaces("Quay", [], controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
    const fresh = respondWith([place("Quay", 3.58)]);
    expect((await searchNearbyMapPlaces("Quay", []))[0]?.longitude).toBe(3.58);
    expect(fresh).toHaveBeenCalledTimes(2);
  });
});

function place(name: string, longitude: number): DirectoryPlace {
  return {
    id: `overture-${longitude}`, name, latitude: 6.51, longitude, aliases: [], state: "lagos", kind: "park",
    address: "2 First St", locality: "Yaba", source: "overture", attribution: "Overture Maps",
  };
}

function photon(name: string, longitude: number, countrycode = "NG") {
  return {
    geometry: { coordinates: [longitude, 6.51] },
    properties: { name, district: "Yaba", state: "Lagos", countrycode },
  };
}

function respondWith(places: DirectoryPlace[], features: ReturnType<typeof photon>[] = []) {
  const request = vi.fn(async (url: string) => Response.json(url.includes("/places/search?") ? { places } : { features }));
  vi.stubGlobal("fetch", request);
  return request;
}
