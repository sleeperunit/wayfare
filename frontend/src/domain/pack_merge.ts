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
    if (saved?.version === bundle.version) continue;
    byId.set(bundle.pack_id, mergeCommunityEdits(bundle, saved));
    hasUpgrade = true;
  }
  return hasUpgrade ? Array.from(byId.values()) : cached;
}

export function preserveCommunityEdits(incoming: Packs, current: Packs): Packs {
  const byId = new Map(current.map((pack) => [pack.pack_id, pack]));
  const merged = incoming.map((pack) => mergeCommunityEdits(pack, byId.get(pack.pack_id)));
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

function mergeCommunityEdits(incoming: CompiledCityPack, current?: CompiledCityPack): CompiledCityPack {
  if (!current || current === incoming) return incoming;
  const knownStops = new Set(incoming.stops.map((stop) => stop.slug));
  const customStops = current.stops.filter((stop) => isCommunityCustomStop(stop) && !knownStops.has(stop.slug));
  const confirmed = new Set(incoming.corridors.filter(hasConfirmedReport).map(routeKey));
  const edits = current.corridors.filter((corridor) =>
    isLocalEdit(corridor) && !confirmed.has(routeKey(corridor)),
  );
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
