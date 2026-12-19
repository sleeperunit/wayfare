import type { CompiledCityPack, CorridorItem, FareSummaryView, StopZoneItem } from "../types";
import { resolveStopMatches } from "./offline_router";

type Packs = readonly CompiledCityPack[];

export function isCommunityCustomStop(stop: StopZoneItem): boolean {
  return stop.slug.startsWith("user-stop-") || stop.slug.startsWith("local-stop-");
}

export function restorePacks(cached: Packs, bundled: Packs): Packs {
  if (!cached.length) return bundled;
  const byId = new Map(cached.map((pack) => [pack.pack_id, pack]));
  let hasUpgrade = false;
  for (const bundle of bundled) {
    const saved = byId.get(bundle.pack_id);
    if (saved && !isOlder(saved, bundle)) continue;
    byId.set(bundle.pack_id, mergeCommunityEdits(bundle, saved));
    hasUpgrade = true;
  }
  return hasUpgrade ? Array.from(byId.values()) : cached;
}

export function preserveCommunityEdits(incoming: Packs, current: Packs, bundled: Packs = []): Packs {
  const byId = new Map(current.map((pack) => [pack.pack_id, pack]));
  const merged = incoming.map((pack) => {
    const saved = byId.get(pack.pack_id);
    if (saved === pack) return pack;
    const bundle = bundled.find((seed) => seed.pack_id === pack.pack_id);
    return mergeCommunityEdits(bundle ? applySeedMetadata(pack, bundle) : pack, saved);
  });
  const unchanged = merged.length === current.length && merged.every((pack, index) => pack === current[index]);
  return unchanged ? current : merged;
}

export function applyFareSummary(
  packs: Packs, originLabel: string, destinationLabel: string, summary: FareSummaryView,
): Packs {
  const stops = packs.flatMap((pack) => pack.stops);
  const origin = resolveStopMatches(stops, originLabel, 1)[0];
  const destination = resolveStopMatches(stops, destinationLabel, 1)[0];
  if (!origin || !destination) return packs;
  let hasMatch = false;
  const updated = packs.map((pack) => ({
    ...pack,
    corridors: pack.corridors.map((corridor) => {
      if (corridor.origin_slug !== origin.slug || corridor.destination_slug !== destination.slug) return corridor;
      hasMatch = true;
      return {
        ...corridor,
        off_peak_fare_min: summary.p25_fare,
        off_peak_fare_max: summary.median_fare,
        peak_fare_min: summary.median_fare,
        peak_fare_max: Math.max(summary.median_fare, summary.p75_fare),
        verification_status: corridor.verification_status === "community_traced" ? "community_traced" : "crowdsourced",
      };
    }),
  }));
  return hasMatch ? updated : packs;
}

function isOlder(pack: CompiledCityPack, seed: CompiledCityPack): boolean {
  return pack.version.localeCompare(seed.version, "en", { numeric: true }) < 0;
}

// Older servers may still serve aliases for unrelated places. Keep their prices and traces.
function applySeedMetadata(pack: CompiledCityPack, seed: CompiledCityPack): CompiledCityPack {
  const upgrade = isOlder(pack, seed);
  const stops = new Map(seed.stops.map((stop) => [stop.slug, stop]));
  const corridors = new Map(seed.corridors.map((corridor) => [corridor.slug, corridor]));
  return {
    ...pack,
    version: upgrade ? seed.version : pack.version,
    stops: upgrade ? pack.stops.map((stop) => stops.get(stop.slug) ?? stop) : pack.stops,
    corridors: pack.corridors.map((corridor) => {
      const original = corridors.get(corridor.slug);
      if (!original || corridor.intermediate_stop_slugs || corridor.verification_status === "community_traced") return corridor;
      return { ...corridor, intermediate_stop_slugs: original.intermediate_stop_slugs };
    }),
  };
}

function mergeCommunityEdits(incoming: CompiledCityPack, current?: CompiledCityPack): CompiledCityPack {
  if (!current || current === incoming) return incoming;
  const knownStops = new Set(incoming.stops.map((stop) => stop.slug));
  const customStops = current.stops.filter((stop) => isCommunityCustomStop(stop) && !knownStops.has(stop.slug));
  const confirmed = new Map(incoming.corridors.filter(hasConfirmedReport).map((route) => [routeKey(route), route]));
  const edits = current.corridors.filter(isLocalEdit).flatMap((local) => {
    const report = confirmed.get(routeKey(local));
    if (!report) return [local];
    if (!local.has_pending_trace || report.verification_status === "community_traced") return [];
    // A fare report confirms prices, not the path drawn on this device.
    return [{
      ...report,
      coordinates: local.coordinates,
      estimated_minutes: local.estimated_minutes,
      verification_status: "community_traced",
      has_pending_trace: true,
    }];
  });
  if (!edits.length && !customStops.length) return incoming;
  const overrides = new Set(edits.map(routeKey));
  return {
    ...incoming,
    stops: [...incoming.stops, ...customStops],
    corridors: [...incoming.corridors.filter((corridor) => !overrides.has(routeKey(corridor))), ...edits],
  };
}

function routeKey(corridor: CorridorItem): string {
  return `${corridor.origin_slug}->${corridor.destination_slug}`;
}

function isLocalEdit(corridor: CorridorItem): boolean {
  return corridor.slug.startsWith("local-") || corridor.verification_status === "community_traced" ||
    (corridor.verification_status === "crowdsourced" && corridor.peak_fare_max > 0);
}

function hasConfirmedReport(corridor: CorridorItem): boolean {
  return corridor.verification_status === "community_traced" ||
    (corridor.verification_status !== "seeded" && corridor.peak_fare_max > 0);
}
