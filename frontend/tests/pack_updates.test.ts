import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as client from "../src/api/client";
import { preserveCommunityEdits, restorePacks } from "../src/domain/pack_merge";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import { loadCachedPacks } from "../src/storage/offline_store";
import type { CompiledCityPack } from "../src/types";
import { useCityPacks } from "../src/useCityPacks";

const original = BUNDLED_CITY_PACKS[0]!;
const reported = {
  ...original,
  corridors: original.corridors.map((corridor) => ({
    ...corridor, verification_status: "crowdsourced", off_peak_fare_min: 500, peak_fare_max: 500,
  })),
};

afterEach(() => { vi.restoreAllMocks(); });

describe("City Pack cache", () => {
  it("does not roll back a fare saved while a refresh was pending", async () => {
    let finishDownload!: (packs: CompiledCityPack[]) => void;
    vi.spyOn(client, "syncCityPacksFromServer").mockImplementation(() => new Promise((resolve) => {
      finishDownload = resolve;
    }));
    const notify = vi.fn();
    const { result: packs } = renderHook(() => useCityPacks(notify));
    const refreshing = packs.current.refreshPacks();
    await act(() => packs.current.updatePacks(() => [reported]));
    finishDownload([original]);
    expect(await refreshing).toBe(false);
    expect(packs.current.allPacks[0]).toBe(reported);
    expect(await loadCachedPacks()).toEqual([reported]);
  });

  it("does not restore misleading names and aliases when the server is behind the app", () => {
    const legacy = {
      ...reported, version: "2026.12.4", etag: "live",
      stops: reported.stops.map((stop) => ({ ...stop, aliases: ["unrelated city"] })),
      corridors: reported.corridors.map(({ intermediate_stop_slugs: _, ...corridor }) => corridor),
    };
    const [merged] = preserveCommunityEdits([legacy], [original], BUNDLED_CITY_PACKS);
    expect(merged?.stops).toEqual(original.stops);
    expect(merged?.corridors).toEqual(reported.corridors);
    expect(merged?.etag).toBe("live");
  });

  it("merges new fares without losing an unsynced trace or applying it in reverse", () => {
    const route = original.corridors[0]!;
    const trace = {
      ...route, verification_status: "community_traced", has_pending_trace: true, estimated_minutes: 43,
      coordinates: [route.coordinates[0]!, [7.004, 4.849] as const, route.coordinates.at(-1)!],
    };
    const fare = { ...reported.corridors[0]!, slug: "server-route", callout_label: "New callout" };
    const reverse = { ...fare, slug: "return", origin_slug: fare.destination_slug, destination_slug: fare.origin_slug };
    const refreshed = { ...reported, corridors: [fare, reverse], etag: "new-fares" };
    const [merged] = preserveCommunityEdits([refreshed], [{ ...original, corridors: [trace] }]);
    expect(merged?.etag).toBe("new-fares");
    expect(merged?.corridors).toHaveLength(2);
    expect(merged?.corridors).toContain(reverse);
    expect(merged?.corridors).toContainEqual({
      ...fare, verification_status: "community_traced", has_pending_trace: true,
      estimated_minutes: trace.estimated_minutes, coordinates: trace.coordinates,
    });
    const confirmed = { ...refreshed, corridors: [{ ...fare, verification_status: "community_traced" }, reverse] };
    expect(preserveCommunityEdits([confirmed], [merged!])).toEqual([confirmed]);
  });

  it("does not treat every cached community trace as a pending device edit", () => {
    const cached = {
      ...original, corridors: [{ ...original.corridors[0]!, verification_status: "community_traced" }],
    };
    expect(preserveCommunityEdits([reported], [cached])).toEqual([reported]);
  });

  it("keeps reports and additional cached regions during a bundle upgrade", () => {
    const extra = { ...original, pack_id: "additional-region" };
    const upgraded = restorePacks([reported, extra], [{ ...original, version: "new" }]);
    expect(upgraded[0]?.version).toBe("new");
    expect(upgraded[0]?.corridors).toEqual(reported.corridors);
    expect(upgraded).toContain(extra);
  });
});
