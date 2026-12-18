import type { StopZoneItem } from "../types";

export function normalizePlaceText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Only complete, unambiguous identities are safe for routing or recording a fare. */
export function resolveStopMatches(
  stops: readonly StopZoneItem[], query: string, limit = 1,
): StopZoneItem[] {
  const normalized = normalizePlaceText(query);
  if (!normalized || limit < 1) return [];
  const identifier = query.trim().toLowerCase();
  const identified = stops.find((stop) => stop.slug === identifier);
  if (identified) return [identified];
  const names = stops.filter((stop) => normalizePlaceText(stop.name) === normalized);
  const candidates = names.length ? names : stops.filter((stop) =>
    stop.aliases.some((alias) => normalizePlaceText(alias) === normalized),
  );
  const unique = new Map(candidates.map((stop) => [stop.slug, stop]));
  return unique.size === 1 ? [candidates[0]!] : [];
}

export function rankStopSuggestions(
  stops: readonly StopZoneItem[], query: string, limit: number,
): StopZoneItem[] {
  const normalized = normalizePlaceText(query);
  if (!normalized) return [];
  return stops.map((stop) => ({ stop, score: suggestionScore(stop, normalized) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.stop.name.localeCompare(right.stop.name))
    .slice(0, limit)
    .map(({ stop }) => stop);
}

function suggestionScore(stop: StopZoneItem, query: string): number {
  // Legacy IDs contain old service areas (e.g. lagos-yaba-cms), not searchable place names.
  const names = [stop.name, ...stop.aliases].map(normalizePlaceText);
  if (names.includes(query)) return 4;
  if (names.some((name) => name.startsWith(query))) return 3;
  if (names.some((name) => name.includes(` ${query}`))) return 2;
  const words = [...names, normalizePlaceText(stop.zone_name)].join(" ").split(" ");
  return query.split(" ").every((term) => words.some((word) => word.startsWith(term))) ? 1 : 0;
}
