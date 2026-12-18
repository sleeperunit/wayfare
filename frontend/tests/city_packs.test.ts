import { describe, expect, it, vi, type Mock } from "vitest";
import { refreshCityPacks } from "../src/api/city_packs";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import type { CompiledCityPack } from "../src/types";

type FetchWithTimeout = Parameters<typeof refreshCityPacks>[1];

const CATALOG_PATH = "/api/v1/packs";
const CACHED_PACK = cityPack("cached", '"previous"');
const UNCHANGED_PACK = cityPack("unchanged", 'W/"current"');

describe("refreshCityPacks", () => {
  it("keeps three bundles in flight, refills free slots and returns catalog order", async () => {
    const packIds = ["north", "south", "east", "west"];
    const pending = new Map<string, (response: Response) => void>();
    const fetchWithTimeout = async (path: string): Promise<Response> => {
      if (path === CATALOG_PATH) return Response.json(catalog(packIds));
      return new Promise<Response>((resolveBundle) => pending.set(path, resolveBundle));
    };
    const complete = (packId: string): void => {
      const path = bundlePath(packId);
      const resolveBundle = pending.get(path);
      if (!resolveBundle) throw new Error(`No pending request for ${packId}`);
      pending.delete(path);
      resolveBundle(Response.json(cityPack(packId)));
    };

    const refreshing = refreshCityPacks([], fetchWithTimeout);
    await vi.waitFor(() => {
      expect([...pending.keys()]).toEqual(["north", "south", "east"].map(bundlePath));
    });
    complete("south");
    await vi.waitFor(() => {
      expect([...pending.keys()]).toEqual(["north", "east", "west"].map(bundlePath));
    });
    complete("west");
    complete("east");
    complete("north");

    expect((await refreshing).map((pack) => pack.pack_id)).toEqual(packIds);
  });

  it("reuses a 304 by identity and takes fresh ETags only from response headers", async () => {
    const updated = { ...CACHED_PACK, version: "next", etag: '"body-tag"' };
    const added = cityPack("added", '"ignore-me"');
    const fetchWithTimeout = serveCatalog(catalog(["unchanged", "added", "cached"]), {
      unchanged: new Response(null, { status: 304 }),
      added: Response.json(added),
      cached: Response.json(updated, { headers: { ETag: '"next"' } }),
    });

    const refreshed = await refreshCityPacks([CACHED_PACK, UNCHANGED_PACK], fetchWithTimeout);

    expect(refreshed[0]).toBe(UNCHANGED_PACK);
    expect(refreshed[1]).toStrictEqual({ ...added, etag: undefined });
    expect(refreshed[2]).toStrictEqual({ ...updated, etag: '"next"' });
    expect(fetchWithTimeout).toHaveBeenCalledWith(bundlePath("unchanged"), {
      headers: { "If-None-Match": UNCHANGED_PACK.etag },
    });
    expect(fetchWithTimeout).toHaveBeenCalledWith(bundlePath("cached"), {
      headers: { "If-None-Match": CACHED_PACK.etag },
    });
    expect(fetchWithTimeout).toHaveBeenCalledWith(bundlePath("added"), { headers: {} });
  });

  it("retains failed cached packs in place, skips unavailable new packs and appends local packs", async () => {
    const localFirst = cityPack("local-first");
    const localLast = cityPack("local-last");
    const timedOut = cityPack("timeout");
    const malformed = cityPack("malformed");
    const existing = Object.freeze([
      localFirst,
      UNCHANGED_PACK,
      malformed,
      CACHED_PACK,
      localLast,
      timedOut,
    ]);
    const packIds = ["cached", "missing", "timeout", "uncached", "unchanged", "malformed"];
    const fetchWithTimeout = serveCatalog(catalog(packIds), {
      cached: new Response(null, { status: 503 }),
      missing: new TypeError("Network unavailable"),
      timeout: new DOMException("Request aborted", "AbortError"),
      uncached: new Response(null, { status: 304 }),
      unchanged: new Response(null, { status: 304 }),
      malformed: new Response("not JSON"),
    });

    const refreshed = await refreshCityPacks(existing, fetchWithTimeout);

    const expected = [CACHED_PACK, timedOut, UNCHANGED_PACK, malformed, localFirst, localLast];
    expect(refreshed).toHaveLength(expected.length);
    expected.forEach((pack, index) => expect(refreshed[index]).toBe(pack));
  });

  it("requests each valid catalog ID once and ignores malformed or unsafe entries", async () => {
    const entries = [
      null,
      false,
      [],
      {},
      "cached",
      { pack_id: 42 },
      ...catalog(["", " ", "cached", "../other", "other?query", "overlong".repeat(10)]),
      ...catalog(["added", "cached", "added"]),
    ];
    const fetchWithTimeout = serveCatalog(entries, {
      cached: new Response(null, { status: 304 }),
      added: Response.json(cityPack("added")),
    });
    const local = cityPack("local");

    const refreshed = await refreshCityPacks([local, CACHED_PACK, local], fetchWithTimeout);

    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
    expect(refreshed.map((pack) => pack.pack_id)).toEqual(["cached", "added", "local"]);
  });

  it.each([
    { defect: "a mismatched ID", changes: { pack_id: "unchanged" } },
    { defect: "a missing version", changes: { version: undefined } },
    { defect: "blank metadata", changes: { display_name: " " } },
    { defect: "missing stops", changes: { stops: null } },
    { defect: "non-array corridors", changes: { corridors: {} } },
    { defect: "an emptied graph", changes: { stops: [], corridors: [] } },
    { defect: "a malformed stop", changes: { stops: [null] } },
    { defect: "a malformed corridor", changes: { corridors: [{}] } },
    {
      defect: "a corridor without vehicle modes",
      changes: { corridors: [{ ...CACHED_PACK.corridors[0], vehicle_modes: [] }] },
    },
    {
      defect: "a single-vertex route",
      changes: { corridors: [{ ...CACHED_PACK.corridors[0], coordinates: [[0, 0]] }] },
    },
  ])("does not overwrite a cached pack for $defect", async ({ changes }) => {
    const fetchWithTimeout = serveCatalog(catalog(["cached", "unchanged"]), {
      cached: Response.json({ ...CACHED_PACK, ...changes }, { headers: { ETag: '"invalid"' } }),
      unchanged: new Response(null, { status: 304 }),
    });

    const refreshed = await refreshCityPacks([CACHED_PACK, UNCHANGED_PACK], fetchWithTimeout);

    expect(refreshed[0]).toBe(CACHED_PACK);
    expect(refreshed[1]).toBe(UNCHANGED_PACK);
  });

  it("keeps a geometry-only community trace without inventing a vehicle or confirmed service", async () => {
    const trace = { ...CACHED_PACK.corridors[0]!, verification_status: "community_traced", vehicle_modes: [] };
    const fetchWithTimeout = serveCatalog(catalog(["cached"]), {
      cached: Response.json({ ...CACHED_PACK, corridors: [trace] }),
    });
    const refreshed = await refreshCityPacks([CACHED_PACK], fetchWithTimeout);
    const trips = findOfflineItineraries(refreshed, trace.origin_slug, trace.destination_slug);
    expect(trips).toMatchObject([{
      strategyLabel: "Estimated route",
      legs: [{ corridorSlug: trace.slug, vehicleModes: [], coordinates: trace.coordinates }],
    }]);
  });

  it("rejects a wholly failed refresh even with cached and local fallbacks", async () => {
    const fetchWithTimeout = serveCatalog(catalog(["cached", "failed", "uncached", "invalid"]), {
      cached: new Response(null, { status: 500 }),
      failed: new TypeError("Network unavailable"),
      uncached: new Response(null, { status: 304 }),
      invalid: Response.json(CACHED_PACK),
    });
    const refreshing = refreshCityPacks([CACHED_PACK, cityPack("local")], fetchWithTimeout);
    await expect(refreshing).rejects.toThrow(AggregateError);
  });

  it("preserves the empty catalog no-op without reporting local packs as updates", async () => {
    const fetchWithTimeout = serveCatalog([], {});
    await expect(refreshCityPacks([CACHED_PACK], fetchWithTimeout)).resolves.toEqual([]);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each([
    { failure: "HTTP error", response: new Response(null, { status: 503 }) },
    { failure: "invalid JSON", response: new Response("not JSON") },
    { failure: "non-array catalog", response: Response.json({ packs: [] }) },
    { failure: "no valid IDs", response: Response.json([null, {}, { pack_id: " " }]) },
  ])("rejects a catalog with $failure before fetching bundles", async ({ response }) => {
    const fetchWithTimeout = vi.fn<FetchWithTimeout>().mockResolvedValue(response);
    await expect(refreshCityPacks([CACHED_PACK], fetchWithTimeout)).rejects.toThrow();
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });
});

function cityPack(packId: string, etag?: string): CompiledCityPack {
  const template = BUNDLED_CITY_PACKS[0]!;
  return Object.freeze({
    ...template,
    pack_id: packId,
    stops: template.stops.map((stop) => ({ ...stop, pack_id: packId })),
    etag,
  });
}

function catalog(packIds: readonly string[]): Pick<CompiledCityPack, "pack_id">[] {
  return packIds.map((packId) => ({ pack_id: packId }));
}

function bundlePath(packId: string): string {
  return `${CATALOG_PATH}/${packId}/bundle`;
}

function serveCatalog(
  entries: readonly unknown[],
  bundles: Readonly<Record<string, Response | Error>>,
): Mock<FetchWithTimeout> {
  const routes = new Map(Object.entries(bundles).map(([packId, reply]) => [bundlePath(packId), reply]));
  return vi.fn<FetchWithTimeout>(async (path) => {
    if (path === CATALOG_PATH) return Response.json(entries);
    const reply = routes.get(path);
    if (!reply) throw new Error(`Unexpected request to ${path}`);
    if (!(reply instanceof Response)) throw reply;
    return reply;
  });
}
