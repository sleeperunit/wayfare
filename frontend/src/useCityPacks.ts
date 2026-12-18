import { useCallback, useRef, useState } from "react";
import { syncCityPacksFromServer } from "./api/client";
import { preserveCommunityEdits, restorePacks } from "./domain/pack_merge";
import { BUNDLED_CITY_PACKS } from "./packs/bundled_packs";
import { saveCachedPacks } from "./storage/offline_store";
import type { CompiledCityPack } from "./types";

type Packs = readonly CompiledCityPack[];

export function useCityPacks(notify: (message: string) => void) {
  const [allPacks, setPacks] = useState<Packs>(BUNDLED_CITY_PACKS);
  const latest = useRef(allPacks);
  const writes = useRef(Promise.resolve());

  const publish = useCallback((next: Packs, shouldSave: boolean): Promise<void> => {
    latest.current = next;
    setPacks(next);
    if (!shouldSave) return Promise.resolve();
    // Keep IndexedDB writes ordered even when two UI actions finish together.
    writes.current = writes.current.then(() => saveCachedPacks(next)).catch(() => {
      notify("Could not save offline routes on this device. Check available storage.");
    });
    return writes.current;
  }, [notify]);

  const initializePacks = useCallback((cached: Packs) => {
    if (latest.current !== BUNDLED_CITY_PACKS) return;
    const restored = restorePacks(cached, BUNDLED_CITY_PACKS);
    return publish(restored, restored !== cached);
  }, [publish]);

  const updatePacks = useCallback((apply: (snapshot: Packs) => Packs) => {
    const next = apply(latest.current);
    return next === latest.current ? Promise.resolve() : publish(next, true);
  }, [publish]);

  const refreshPacks = useCallback(async (): Promise<boolean> => {
    const snapshot = latest.current;
    const incoming = await syncCityPacksFromServer(snapshot);
    // A response based on old ETags cannot supersede a newer fare or trace edit.
    if (latest.current !== snapshot || !incoming.length) return false;
    await updatePacks((current) => preserveCommunityEdits(incoming, current, BUNDLED_CITY_PACKS));
    return true;
  }, [updatePacks]);

  return { allPacks, initializePacks, updatePacks, refreshPacks };
}
