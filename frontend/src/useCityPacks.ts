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

  const updatePacks = useCallback((apply: (snapshot: Packs) => Packs, requireStorage = false) => {
    const snapshot = latest.current;
    const next = apply(snapshot);
    if (next === snapshot) return Promise.resolve();
    if (!requireStorage) return publish(next, true);

    // A device-only edit has no server copy. Do not replace the open draft until it is durable.
    const commit = writes.current.then(async () => {
      const conflict = "Routes changed while saving. Check the line and try again.";
      if (snapshot !== latest.current) throw new Error(conflict);
      await saveCachedPacks(next).catch(() => {
        throw new Error("Could not save this line on your device. Check available storage and try again.");
      });
      if (snapshot !== latest.current) throw new Error(conflict);
      await publish(next, false);
    });
    // Propagate the error to the editor without blocking later writes.
    writes.current = commit.catch(() => undefined);
    return commit;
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
