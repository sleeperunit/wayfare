import { isDirectoryPlace, type DirectoryPlace } from "../domain/directory_places";
import { NIGERIA_STATES, type NigeriaStateMeta } from "../packs/nigeria_states";
import { replaceOfflinePlaces, type SavedDirectory } from "../storage/offline_places";
import { resolveApiUrl } from "./client";

export const SEARCH_LIMIT = 10;
const PAGE_LIMIT = 1_000;
const PAGE_TIMEOUT_MS = 30_000;
const SEARCH_TIMEOUT_MS = 6_000;

export class StaleDirectoryError extends Error {}

export function directorySearchUrl(query: string, region?: NigeriaStateMeta): string {
  const params = new URLSearchParams({ q: query, limit: String(SEARCH_LIMIT) });
  if (region) {
    params.set("state", region.code);
    params.set("lat", String(region.centerLat));
    params.set("lon", String(region.centerLon));
  }
  return resolveApiUrl(`/api/v1/places/search?${params}`);
}

export function parseDirectory(payload: unknown, downloadState?: string): DirectoryPlace[] {
  const places = (payload as { places?: unknown } | null)?.places;
  if (!Array.isArray(places)) throw new Error("Invalid place directory");
  const valid = places.filter(isDirectoryPlace);
  if (places.length && !valid.length) throw new Error("Invalid directory places");
  // A bad suggestion can be skipped, but never replace an offline index with a partial snapshot.
  if (downloadState && (places.length > PAGE_LIMIT || valid.length !== places.length ||
    valid.some((place) => place.state !== downloadState))) throw new Error("Invalid state directory page");
  return valid;
}

export async function downloadStatePlaces(
  state: string, signal: AbortSignal, onProgress?: (count: number) => void,
): Promise<SavedDirectory> {
  signal.throwIfAborted();
  if (!navigator.onLine) throw new Error("Go online to download places");
  if (!NIGERIA_STATES.some(({ code }) => code === state)) throw new Error("Unknown state");
  return replaceOfflinePlaces(state, statePages(state, signal), signal, onProgress);
}

export async function requestPlaceJson(
  url: string, signal?: AbortSignal, timeout = SEARCH_TIMEOUT_MS,
): Promise<unknown> {
  signal?.throwIfAborted();
  if (!navigator.onLine) throw new Error("Offline");
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = globalThis.setTimeout(cancel, timeout);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: "no-store", referrerPolicy: "no-referrer" });
    if (response.status === 409) throw new StaleDirectoryError("The place directory changed. Retry the download.");
    if (!response.ok) throw new Error(`Places unavailable (${response.status})`);
    const payload: unknown = await response.json();
    controller.signal.throwIfAborted();
    return payload;
  } finally {
    globalThis.clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
  }
}

async function* statePages(state: string, signal: AbortSignal): AsyncGenerator<DirectoryPlace[]> {
  const params = new URLSearchParams({ state, limit: String(PAGE_LIMIT) });
  const seen = new Set<string>();
  while (true) {
    const url = resolveApiUrl(`/api/v1/places/offline?${params}`);
    const payload = await requestPlaceJson(url, signal, PAGE_TIMEOUT_MS);
    const places = parseDirectory(payload, state);
    if (!places.length) throw new Error("No places available for this state");
    const cursor = (payload as { next_cursor?: unknown }).next_cursor;
    if (cursor !== null && (typeof cursor !== "string" || !cursor || seen.has(cursor))) {
      throw new Error("Invalid directory cursor");
    }
    yield places;
    if (cursor === null) return;
    seen.add(cursor);
    params.set("after", cursor);
  }
}
