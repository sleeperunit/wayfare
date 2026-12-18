import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as client from "../src/api/client";
import { restorePacks } from "../src/domain/pack_merge";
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

  it("keeps reports and additional cached regions during a bundle upgrade", () => {
    const extra = { ...original, pack_id: "additional-region" };
    const upgraded = restorePacks([reported, extra], [{ ...original, version: "new" }]);
    expect(upgraded[0]?.version).toBe("new");
    expect(upgraded[0]?.corridors).toEqual(reported.corridors);
    expect(upgraded).toContain(extra);
  });
});
