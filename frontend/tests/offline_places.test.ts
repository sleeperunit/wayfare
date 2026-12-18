import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchNearbyMapPlaces } from "../src/api/geocoder";
import { downloadStatePlaces, StaleDirectoryError } from "../src/api/place_directory";
import { fareEndpoints, resolveSearchPins } from "../src/api/route_endpoints";
import type { DirectoryPlace } from "../src/domain/directory_places";
import { NIGERIA_STATES } from "../src/packs/nigeria_states";
import { listSavedDirectories, removeOfflinePlaces } from "../src/storage/offline_places";

const abia = NIGERIA_STATES.find(({ code }) => code === "abia")!;
const lagos = NIGERIA_STATES.find(({ code }) => code === "lagos")!;
const gate: DirectoryPlace = {
  id: "gate", name: "North Gate", aliases: ["Ọjà Entrance"], kind: "market", state: "abia", locality: "Aba",
  address: "16 Main Road", latitude: 5.11, longitude: 7.38, source: "community", attribution: "Wayfare community",
};
const library: DirectoryPlace = {
  ...gate, id: "library", name: "State Library", aliases: [], longitude: 7.42, source: "osm", attribution: "OSM",
};

beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("offline places", () => {
  it("uses the opaque cursor until null, then finds names, addresses and aliases without a network", async () => {
    const cursor = "#A+B /?&=%";
    const request = vi.fn().mockResolvedValueOnce(page([gate], cursor)).mockResolvedValueOnce(page([library]));
    vi.stubGlobal("fetch", request);
    const saved = await downloadStatePlaces("abia", new AbortController().signal);
    expect(saved).toMatchObject({ state: "abia", count: 2, attributions: [gate.attribution, library.attribution] });
    const [first, second] = request.mock.calls.map(([url]) => new URL(url, location.href));
    expect(first!.pathname).toBe("/api/v1/places/offline");
    expect(Object.fromEntries(first!.searchParams)).toEqual({ state: "abia", limit: "1000" });
    expect(Object.fromEntries(second!.searchParams)).toEqual({ state: "abia", limit: "1000", after: cursor });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await expect(downloadStatePlaces("abia", new AbortController().signal)).rejects.toThrow(/online/);
    expect(await searchNearbyMapPlaces("oja ent", [])).toMatchObject([{ label: gate.name }]);
    expect(await searchNearbyMapPlaces("16 main aba", [])).toHaveLength(2);
    expect(await searchNearbyMapPlaces("Library", [])).toMatchObject([{ label: library.name }]);
    const { route, hint } = await resolveSearchPins({
      originQuery: "Oja Entrance", destinationQuery: library.name, originPin: null, destinationPin: null,
    }, [], new AbortController().signal);
    expect(hint).toBeUndefined();
    expect(route.originQuery).toBe(gate.name);
    expect(fareEndpoints(route, [], null).prefill).toMatchObject({ originCoords: [7.38, 5.11], destinationCoords: [7.42, 5.11] });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps the published index during a refresh, rejects 409, then replaces only the selected state", async () => {
    await install(gate);
    await install({ ...gate, id: "lagos-gate", state: "lagos", latitude: 6.51, longitude: 3.43 });
    const request = vi.fn().mockResolvedValueOnce(page([library], "stale")).mockImplementationOnce(async () => {
      expect(await offline(gate.name)).toHaveLength(2);
      expect(await offline(library.name)).toHaveLength(0);
      return new Response(null, { status: 409 });
    });
    vi.stubGlobal("fetch", request);
    await expect(downloadStatePlaces("abia", new AbortController().signal)).rejects.toBeInstanceOf(StaleDirectoryError);
    expect(await listSavedDirectories()).toHaveLength(2);
    expect((await offline(gate.name, lagos)).map((place) => place.id)).toEqual(["lagos-gate", "gate"]);
    expect((await offline(gate.name, abia)).map((place) => place.id)).toEqual(["gate", "lagos-gate"]);
    expect(await offline(library.name)).toHaveLength(0);
    await install(library);
    expect(await offline(library.name)).toHaveLength(1);
    expect(await offline(gate.name)).toMatchObject([{ id: "lagos-gate" }]);
    await removeOfflinePlaces("abia");
    expect(await offline(library.name)).toHaveLength(0);
    expect(await listSavedDirectories()).toMatchObject([{ state: "lagos" }]);
  });

  it.each([
    ["missing cursor", { places: [library] }],
    ["repeated cursor", { places: [gate], next_cursor: "same" }],
    ["empty page", { places: [], next_cursor: null }],
    ["foreign state", { places: [{ ...library, state: "lagos" }], next_cursor: null }],
    ["invalid coordinate", { places: [{ ...library, latitude: null }], next_cursor: null }],
    ["duplicate ID", { places: [library], next_cursor: null }],
  ])("does not publish a broken page: %s", async (_reason, payload) => {
    await install(gate);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([library], "same")).mockResolvedValueOnce(Response.json(payload)));
    await expect(downloadStatePlaces("abia", new AbortController().signal)).rejects.toThrow();
    expect(await offline(gate.name)).toHaveLength(1);
    expect(await offline(library.name)).toHaveLength(0);
  });

  it("retains pin warnings and searches by mapped district and kind offline", async () => {
    await install({ ...library, locality: "Umuahia", district: "Ukwa West", kind: "library", needs_pin_check: true });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const [match] = await offline("Ukwa library");
    expect(match?.areaHint).toContain("Pin: Ukwa West, Abia");
    expect(match?.areaHint).toContain("Umuahia");
    const resolved = await resolveSearchPins({
      originQuery: library.name, destinationQuery: "West Gate", originPin: null, destinationPin: null,
    }, [], new AbortController().signal);
    expect(resolved.route.originPin).toBeNull();
    expect(resolved.hint).toContain("Check the location");
  });

  it("preserves the previous state and stops paging on cancellation", async () => {
    await install(gate);
    const request = vi.fn().mockResolvedValueOnce(page([library], "next"));
    vi.stubGlobal("fetch", request);
    const controller = new AbortController();
    await expect(downloadStatePlaces("abia", controller.signal, () => controller.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(await offline(gate.name)).toHaveLength(1);
    expect(await offline(library.name)).toHaveLength(0);
  });

  it("cannot resurrect a state removed while a later page was in flight", async () => {
    await install(gate);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([library], "more")).mockImplementationOnce(async () => {
      await removeOfflinePlaces("abia");
      return page([gate]);
    }));
    await expect(downloadStatePlaces("abia", new AbortController().signal)).rejects.toThrow(/superseded/);
    expect(await listSavedDirectories()).toEqual([]);
    expect(await offline(gate.name)).toEqual([]);
  });

  it("bounds matches without missing a later exact name and never auto-pins different branches", async () => {
    const streets = Array.from({ length: 120 }, (_, index) => ({ ...gate, id: `gate-${index}`, name: `North Gate ${index}` }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([...streets, gate, { ...gate, id: "branch", latitude: 5.14 }])));
    await downloadStatePlaces("abia", new AbortController().signal);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const matches = await offline("north gate");
    expect(matches).toHaveLength(10);
    expect(matches.slice(0, 2).map((place) => place.label)).toEqual([gate.name, gate.name]);
    const resolved = await resolveSearchPins({
      originQuery: gate.name, destinationQuery: "West Gate", originPin: null, destinationPin: null,
    }, [], new AbortController().signal);
    expect(resolved.hint).toContain("Choose a specific result");
    expect(resolved.route.originPin).toBeNull();
  });

  it("still returns downloaded results when online providers fail", async () => {
    await install(gate);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Network unavailable")));
    expect(await searchNearbyMapPlaces(gate.name, [])).toMatchObject([{ id: gate.id }]);
  });
});

function page(places: DirectoryPlace[], next_cursor: string | null = null): Response {
  return Response.json({ places, next_cursor });
}

async function install(place: DirectoryPlace): Promise<void> {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([place])));
  await downloadStatePlaces(place.state, new AbortController().signal);
}

function offline(query: string, region = abia) {
  return searchNearbyMapPlaces(query, [], undefined, region, false);
}
