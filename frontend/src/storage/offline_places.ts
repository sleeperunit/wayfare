import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from "idb";
import { directoryKeys, matchesDirectoryTerms, type DirectoryPlace } from "../domain/directory_places";
import { normalizePlaceText } from "../domain/place_matching";

export interface SavedDirectory {
  readonly state: string;
  readonly count: number;
  readonly attributions: readonly string[];
}

interface StateVersions {
  readonly active?: SavedDirectory & { readonly version: string };
  readonly pending?: string;
}

interface PlacesSchema extends DBSchema {
  states: { key: string; value: StateVersions };
  places: {
    key: [string, string];
    value: { place: DirectoryPlace; keys: string[] };
    indexes: { terms: string };
  };
}

type PlacesDatabase = IDBPDatabase<PlacesSchema>;
type WriteTransaction = IDBPTransaction<PlacesSchema, ["states", "places"], "readwrite">;
const CANDIDATES_PER_PREFIX = 80;

export async function listSavedDirectories(): Promise<SavedDirectory[]> {
  const database = await openPlaces();
  try {
    return activeDirectories(await database.getAll("states"));
  } finally {
    database.close();
  }
}

export async function searchOfflinePlaces(
  query: string, preferredState?: string, signal?: AbortSignal,
): Promise<DirectoryPlace[]> {
  const normalized = normalizePlaceText(query);
  if (!normalized) return [];
  const terms = normalized.split(" ");
  const longest = terms.reduce((best, word) => word.length > best.length ? word : best);
  const database = await openPlaces();
  try {
    // Metadata and prefix reads share a snapshot, even during a refresh in another tab.
    const transaction = database.transaction(["states", "places"]);
    const directories = activeDirectories(await transaction.objectStore("states").getAll());
    signal?.throwIfAborted();
    if (!directories.length) return [];
    const index = transaction.objectStore("places").index("terms");
    const budget = Math.floor(CANDIDATES_PER_PREFIX / directories.length);
    const searches = directories.flatMap(({ state, version }) => {
      const limit = state === preferredState ? Math.max(budget, 20) : budget;
      return [`name:${normalized}`, `word:${longest}`].map((key) => {
        const prefix = `${version}:${key}`;
        return index.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`), limit);
      });
    });
    const rows = (await Promise.all(searches)).flat();
    signal?.throwIfAborted();
    const unique = new Map(rows.map(({ place }) => [place.id, place]));
    return [...unique.values()].filter((place) => matchesDirectoryTerms(place, terms));
  } finally {
    database.close();
  }
}

export async function replaceOfflinePlaces(
  state: string, pages: AsyncIterable<readonly DirectoryPlace[]>, signal: AbortSignal,
  onProgress?: (count: number) => void,
): Promise<SavedDirectory> {
  const version = crypto.randomUUID();
  const database = await openPlaces();
  const attributions = new Set<string>();
  let count = 0;
  try {
    await writeState(database, state, async (transaction, versions) => {
      // Reclaim an interrupted download without touching the last complete directory.
      signal.throwIfAborted();
      await deleteVersion(transaction, versions.pending);
      await transaction.objectStore("states").put({ active: versions.active, pending: version }, state);
    });
    for await (const page of pages) {
      signal.throwIfAborted();
      await stagePage(database, state, version, page);
      for (const place of page) attributions.add(place.attribution.trim() || place.source);
      count += page.length;
      onProgress?.(count);
    }
    const active = { state, version, count, attributions: [...attributions] };
    await writeState(database, state, async (transaction, versions) => {
      signal.throwIfAborted();
      requirePending(versions, version);
      await deleteVersion(transaction, versions.active?.version);
      signal.throwIfAborted();
      await transaction.objectStore("states").put({ active }, state);
    });
    return active;
  } catch (error) {
    await discardPending(database, state, version);
    throw error;
  } finally {
    database.close();
  }
}

export async function removeOfflinePlaces(state: string): Promise<void> {
  const database = await openPlaces();
  try {
    await writeState(database, state, async (transaction, versions) => {
      await deleteVersion(transaction, versions.active?.version);
      await deleteVersion(transaction, versions.pending);
      await transaction.objectStore("states").delete(state);
    });
  } finally {
    database.close();
  }
}

function openPlaces(): Promise<PlacesDatabase> {
  return openDB<PlacesSchema>("wayfare-places-db", 1, {
    upgrade(database) {
      database.createObjectStore("states");
      database.createObjectStore("places").createIndex("terms", "keys", { multiEntry: true });
    },
  });
}

function activeDirectories(states: StateVersions[]) {
  return states.flatMap(({ active }) => active ? [active] : []);
}

async function writeState(
  database: PlacesDatabase, state: string,
  update: (transaction: WriteTransaction, versions: StateVersions) => Promise<void>,
): Promise<void> {
  const transaction = database.transaction(["states", "places"] as const, "readwrite");
  try {
    const versions = await transaction.objectStore("states").get(state);
    await update(transaction, versions ?? {});
    await transaction.done;
  } catch (error) {
    // Request errors can already have aborted the transaction.
    try { transaction.abort(); } catch { /* Already inactive. */ }
    await transaction.done.catch(() => undefined);
    throw error;
  }
}

async function deleteVersion(transaction: WriteTransaction, version?: string): Promise<void> {
  if (!version) return;
  // All string IDs sort before the array upper bound.
  await transaction.objectStore("places").delete(IDBKeyRange.bound([version], [version, []]));
}

async function stagePage(
  database: PlacesDatabase, state: string, version: string, page: readonly DirectoryPlace[],
): Promise<void> {
  const rows = page.map((place) => ({ place, keys: directoryKeys(place).map((key) => `${version}:${key}`) }));
  await writeState(database, state, async (transaction, versions) => {
    requirePending(versions, version);
    const store = transaction.objectStore("places");
    await Promise.all(rows.map((row) => store.add(row, [version, row.place.id])));
  });
}

function requirePending(versions: StateVersions, version: string): void {
  if (versions.pending !== version) throw new Error("This download was superseded");
}

async function discardPending(database: PlacesDatabase, state: string, version: string): Promise<void> {
  await writeState(database, state, async (transaction, versions) => {
    if (versions.pending !== version) return;
    await deleteVersion(transaction, version);
    const states = transaction.objectStore("states");
    if (versions.active) await states.put({ active: versions.active }, state);
    else await states.delete(state);
  });
}
