import { areNearbyPlaces, directoryContext, isNigerianPoint, type DirectoryPlace } from "../domain/directory_places";
import { haversineDistanceMeters, MAX_PIN_WALK_METERS } from "../domain/offline_graph";
import type { CustomEndpointPin } from "../domain/offline_router";
import { normalizePlaceText } from "../domain/place_matching";
import type { NigeriaStateMeta } from "../packs/nigeria_states";
import { searchOfflinePlaces } from "../storage/offline_places";
import type { StopZoneItem } from "../types";
import { directorySearchUrl, parseDirectory, requestPlaceJson, SEARCH_LIMIT } from "./place_directory";

export interface MapPlaceSuggestion {
  readonly id: string;
  readonly label: string;
  readonly aliases?: readonly string[];
  readonly needsPinCheck?: boolean;
  readonly isHistorical?: boolean;
  readonly areaHint: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly attribution: string;
  readonly nearestStop: StopZoneItem | null;
}

interface Candidate extends Omit<MapPlaceSuggestion, "nearestStop"> {
  readonly state?: string;
}

interface RankedCandidate {
  readonly place: Candidate;
  readonly names: readonly string[];
  readonly score: number;
}

interface PhotonFeature {
  readonly geometry?: { coordinates?: [number, number] };
  readonly properties?: {
    countrycode?: string; name?: string; housenumber?: string; street?: string;
    district?: string; city?: string; county?: string; state?: string;
    osm_id?: number; osm_type?: string; osm_value?: string; type?: string;
  };
}

export const OSM_CREDIT = "© OpenStreetMap contributors";
const PHOTON_URL = import.meta.env.VITE_PHOTON_URL?.trim() || "https://photon.komoot.io/api/";
const MIN_DIRECTORY_MATCHES = 3;

const CACHE_TTL_MS = 300_000;
const MAX_QUERIES = 50;
const CACHE = new Map<string, { expires: number; places: Candidate[] }>();

export async function searchNearbyMapPlaces(
  queryText: string, stops: readonly StopZoneItem[], signal?: AbortSignal, region?: NigeriaStateMeta,
  isOnline = navigator.onLine, onPartial?: (places: MapPlaceSuggestion[]) => void,
): Promise<MapPlaceSuggestion[]> {
  const query = queryText.trim();
  if (query.length < 3 || signal?.aborted || !normalizePlaceText(query)) return [];
  const saved = searchOfflinePlaces(query, region?.code, signal).then((places) => places.map(fromDirectory));
  const suggestions = (places: Candidate[]) => places.map((place) => ({ ...place, nearestStop: nearbyStop(place, stops) }));
  const places = isOnline && navigator.onLine
    ? await onlinePlaces(query, saved, signal, region, (matches) => onPartial?.(suggestions(matches)))
    : rankPlaces(await saved, query, region);
  signal?.throwIfAborted();
  return suggestions(places);
}

export function placePin(place: MapPlaceSuggestion): CustomEndpointPin {
  return {
    label: place.label, longitude: place.longitude, latitude: place.latitude,
    nearestStopSlug: place.nearestStop?.slug ?? "",
  };
}

async function onlinePlaces(
  query: string, saved: Promise<Candidate[]>, signal: AbortSignal | undefined, region: NigeriaStateMeta | undefined,
  showDirectory: (places: Candidate[]) => void,
): Promise<Candidate[]> {
  const [directory, local] = await Promise.allSettled([
    lookup(directorySearchUrl(query, region), (payload) => parseDirectory(payload).map(fromDirectory), signal),
    saved,
  ]);
  signal?.throwIfAborted();
  const matches = rankPlaces([
    ...(directory.status === "fulfilled" ? directory.value : []),
    ...(local.status === "fulfilled" ? local.value : []),
  ], query, region);
  if (matches.length >= MIN_DIRECTORY_MATCHES || !navigator.onLine) return matches;
  if (directory.status === "rejected" && directory.reason?.name === "AbortError") {
    if (matches.length) return matches;
    throw directory.reason;
  }
  // Let riders pick a local match immediately. Only the final list may resolve typed routes.
  if (matches.length) showDirectory(matches);
  try {
    const fallback = await lookup(photonUrl(query, region), parsePhoton, signal);
    return rankPlaces([...matches, ...fallback], query, region);
  } catch (error) {
    signal?.throwIfAborted();
    if (matches.length || directory.status === "fulfilled") return matches;
    throw error;
  }
}

async function lookup(
  url: string, parse: (payload: unknown) => Candidate[], signal?: AbortSignal,
): Promise<Candidate[]> {
  const cached = CACHE.get(url);
  if (cached && cached.expires > Date.now()) return cached.places;
  const places = parse(await requestPlaceJson(url, signal)).slice(0, SEARCH_LIMIT);
  signal?.throwIfAborted();
  if (CACHE.size >= MAX_QUERIES) CACHE.delete(CACHE.keys().next().value!);
  CACHE.set(url, { expires: Date.now() + CACHE_TTL_MS, places });
  return places;
}

function fromDirectory(place: DirectoryPlace): Candidate {
  return {
    id: place.id, label: place.name.trim(), aliases: place.aliases, state: place.state,
    latitude: place.latitude, longitude: place.longitude, areaHint: directoryContext(place),
    attribution: place.attribution.trim() || place.source,
    needsPinCheck: place.needs_pin_check, isHistorical: place.source === "grid3",
  };
}

function rankPlaces(candidates: Candidate[], query: string, region?: NigeriaStateMeta): Candidate[] {
  const needle = normalizePlaceText(query);
  const ranked: RankedCandidate[] = [];
  // Prefer a current namesake over an archival school pin before collapsing nearby duplicates.
  const ordered = candidates.toSorted((left, right) => Number(!!left.isHistorical) - Number(!!right.isHistorical));
  for (const place of ordered) {
    const names = [place.label, ...(place.aliases ?? [])].map(normalizePlaceText);
    const tier = names.includes(needle) ? 3 : names.some((name) => name.startsWith(needle)) ? 2 : 1;
    const score = 2 * tier + Number(!!region && place.state === region.code);
    const candidate = { place, names, score };
    if (!ranked.some((prior) => isDuplicate(prior, candidate))) ranked.push(candidate);
  }
  return ranked.sort((left, right) => right.score - left.score).slice(0, SEARCH_LIMIT).map(({ place }) => place);
}

function isDuplicate(prior: RankedCandidate, candidate: RankedCandidate): boolean {
  if (prior.place.id === candidate.place.id) return true;
  const sameName = prior.names.includes(candidate.names[0]!) || candidate.names.includes(prior.names[0]!);
  return sameName && areNearbyPlaces(prior.place, candidate.place);
}

function photonUrl(query: string, region?: NigeriaStateMeta): string {
  const url = new URL(PHOTON_URL, window.location.href);
  url.searchParams.set("q", query);
  url.searchParams.set("countrycode", "NG");
  url.searchParams.set("limit", String(SEARCH_LIMIT));
  if (region) {
    url.searchParams.set("lon", String(region.centerLon));
    url.searchParams.set("lat", String(region.centerLat));
    url.searchParams.set("zoom", "9");
  }
  return url.href;
}

function parsePhoton(payload: unknown): Candidate[] {
  const features = (payload as { features?: PhotonFeature[] } | null)?.features;
  if (!Array.isArray(features)) throw new Error("Invalid map search response");
  return features.map(parsePlace).filter((place) => place !== null);
}

function parsePlace(feature: PhotonFeature): Candidate | null {
  const props = feature?.properties;
  const coordinates = feature?.geometry?.coordinates;
  if (props?.countrycode?.toUpperCase() !== "NG" || !Array.isArray(coordinates)) return null;
  const [longitude, latitude] = coordinates;
  if (!isNigerianPoint(latitude, longitude)) return null;
  const address = [props.housenumber, props.street].filter(Boolean).join(" ");
  const label = (props.name || address).trim();
  if (!label) return null;
  const kind = props.type === "street" ? "Street" : props.osm_value?.replaceAll("_", " ");
  const area = [address, props.district, props.city || props.county, props.state]
    .filter((part) => part && part !== label);
  const context = Array.from(new Set(area)).join(", ");
  const areaHint = [kind === "yes" ? null : kind, context || "Nigeria"].filter(Boolean).join(" · ");
  return {
    id: `photon-${props.osm_type}-${props.osm_id}-${latitude}-${longitude}`,
    label, areaHint, latitude, longitude, attribution: OSM_CREDIT,
  };
}

function nearbyStop(place: Candidate, stops: readonly StopZoneItem[]): StopZoneItem | null {
  let nearestStop: StopZoneItem | null = null;
  let closest = MAX_PIN_WALK_METERS;
  for (const stop of stops) {
    const meters = haversineDistanceMeters(place.latitude, place.longitude, stop.latitude, stop.longitude);
    if (meters > closest) continue;
    closest = meters;
    nearestStop = stop;
  }
  return nearestStop;
}
