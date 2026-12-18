import type { CompiledCityPack } from "../types";

type FetchWithTimeout = (input: string, init?: RequestInit) => Promise<Response>;

const PACK_CATALOG_PATH = "/api/v1/packs";
const MAX_CONCURRENT_BUNDLES = 3;
const MAX_PACK_ID_LENGTH = 64;
const PACK_ID_PATTERN = /^[a-z0-9-]+$/;
const MIN_ROUTE_VERTICES = 2;
const COORDINATE_DIMENSIONS = 2;

/** Refresh in catalog order, retaining offline packs only alongside a confirmed sync. */
export async function refreshCityPacks(
  existingPacks: readonly CompiledCityPack[],
  fetchWithTimeout: FetchWithTimeout,
): Promise<CompiledCityPack[]> {
  const orderedIds = await fetchCatalogIds(fetchWithTimeout);
  if (orderedIds.size === 0) return [];

  const packsById = new Map(existingPacks.map((pack) => [pack.pack_id, pack]));
  const failures: unknown[] = [];
  // Workers share one iterator so the next request starts as soon as any slot frees up.
  const pendingIds = orderedIds.values();
  async function runWorker(): Promise<void> {
    for (const packId of pendingIds) {
      try {
        const pack = await fetchBundle(packId, packsById.get(packId), fetchWithTimeout);
        packsById.set(packId, pack);
      } catch (failure) {
        failures.push(failure);
      }
    }
  }

  const workerCount = Math.min(MAX_CONCURRENT_BUNDLES, orderedIds.size);
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  if (failures.length === orderedIds.size) {
    throw new AggregateError(failures, "Failed to refresh any City Pack");
  }

  for (const pack of existingPacks) orderedIds.add(pack.pack_id);
  return Array.from(orderedIds, (packId) => packsById.get(packId)).filter(
    (pack) => pack !== undefined,
  );
}

async function fetchCatalogIds(fetchWithTimeout: FetchWithTimeout): Promise<Set<string>> {
  const response = await fetchWithTimeout(PACK_CATALOG_PATH);
  if (!response.ok) {
    throw new Error(`Failed to fetch pack catalog (${response.status})`);
  }
  const catalog: unknown = await response.json();
  if (!Array.isArray(catalog)) throw new Error("Invalid pack catalog response");

  const packIds = new Set<string>();
  for (const entry of catalog) {
    if (isCatalogEntry(entry)) packIds.add(entry.pack_id);
  }
  if (catalog.length > 0 && packIds.size === 0) {
    throw new Error("Invalid pack catalog response");
  }
  return packIds;
}

function isCatalogEntry(entry: unknown): entry is Pick<CompiledCityPack, "pack_id"> {
  return (
    isRecord(entry) &&
    typeof entry.pack_id === "string" &&
    entry.pack_id.length <= MAX_PACK_ID_LENGTH &&
    PACK_ID_PATTERN.test(entry.pack_id)
  );
}

async function fetchBundle(
  packId: string,
  cached: CompiledCityPack | undefined,
  fetchWithTimeout: FetchWithTimeout,
): Promise<CompiledCityPack> {
  const headers: Record<string, string> = {};
  if (cached?.etag) headers["If-None-Match"] = cached.etag;
  const response = await fetchWithTimeout(`${PACK_CATALOG_PATH}/${packId}/bundle`, { headers });
  if (response.status === 304 && cached) return cached;
  if (!response.ok) throw new Error(`Failed to fetch pack ${packId} (${response.status})`);

  const bundle: unknown = await response.json();
  if (!isUsableBundle(bundle, packId, cached)) {
    throw new Error(`Invalid bundle for pack ${packId}`);
  }
  return { ...bundle, etag: response.headers.get("etag") ?? undefined };
}

function isUsableBundle(
  bundle: unknown,
  packId: string,
  cached: CompiledCityPack | undefined,
): bundle is Omit<CompiledCityPack, "etag"> {
  if (!isRecord(bundle) || bundle.pack_id !== packId) return false;
  const metadata = [
    bundle.version,
    bundle.display_name,
    bundle.currency_code,
    bundle.currency_symbol,
    bundle.timezone,
  ];
  return (
    metadata.every(isNonBlankString) &&
    hasUsableRows(bundle.stops, cached?.stops, isStop) &&
    hasUsableRows(bundle.corridors, cached?.corridors, isCorridor)
  );
}

function hasUsableRows(
  rows: unknown,
  cachedRows: readonly unknown[] | undefined,
  isUsable: (row: unknown) => boolean,
): boolean {
  // A hollow response must not erase a previously populated offline graph.
  return Array.isArray(rows) && (!cachedRows?.length || rows.length > 0) && rows.every(isUsable);
}

function isStop(stop: unknown): boolean {
  if (!isRecord(stop)) return false;
  return (
    [stop.slug, stop.name, stop.zone_name].every(isNonBlankString) &&
    typeof stop.boarding_hint === "string" &&
    Array.isArray(stop.aliases) &&
    stop.aliases.every((alias: unknown) => typeof alias === "string") &&
    Number.isFinite(stop.latitude) &&
    Number.isFinite(stop.longitude)
  );
}

function isCorridor(corridor: unknown): boolean {
  if (!isRecord(corridor)) return false;
  return (
    [corridor.slug, corridor.origin_slug, corridor.destination_slug].every(isNonBlankString) &&
    (corridor.intermediate_stop_slugs === undefined || (
      Array.isArray(corridor.intermediate_stop_slugs) && corridor.intermediate_stop_slugs.every(isNonBlankString)
    )) &&
    typeof corridor.callout_label === "string" &&
    Array.isArray(corridor.vehicle_modes) &&
    (corridor.vehicle_modes.length > 0 || corridor.verification_status === "community_traced") &&
    corridor.vehicle_modes.every(isNonBlankString) &&
    isRoutePath(corridor.coordinates) &&
    [
      corridor.off_peak_fare_min,
      corridor.off_peak_fare_max,
      corridor.peak_fare_min,
      corridor.peak_fare_max,
      corridor.headway_minutes,
      corridor.estimated_minutes,
    ].every(Number.isFinite)
  );
}

function isRoutePath(coordinates: unknown): boolean {
  return (
    Array.isArray(coordinates) &&
    coordinates.length >= MIN_ROUTE_VERTICES &&
    coordinates.every(isCoordinate)
  );
}

function isCoordinate(pair: unknown): boolean {
  return Array.isArray(pair) && pair.length === COORDINATE_DIMENSIONS && pair.every(Number.isFinite);
}

function isNonBlankString(text: unknown): boolean {
  return typeof text === "string" && text.trim().length > 0;
}

function isRecord(payload: unknown): payload is Record<string, unknown> {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload);
}
