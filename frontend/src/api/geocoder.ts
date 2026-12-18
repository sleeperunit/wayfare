import { haversineDistanceMeters } from "../domain/offline_graph";
import type { CustomEndpointPin } from "../domain/offline_router";
import { normalizePlaceText } from "../domain/place_matching";
import type { NigeriaStateMeta } from "../packs/nigeria_states";
import type { StopZoneItem } from "../types";

export interface MapPlaceSuggestion {
  readonly id: string;
  readonly label: string;
  readonly areaHint: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly nearestStop: StopZoneItem | null;
  readonly distanceToStopMeters: number | null;
}

interface PhotonFeature {
  readonly geometry?: { coordinates?: [number, number] };
  readonly properties?: {
    countrycode?: string; name?: string; housenumber?: string; street?: string;
    district?: string; city?: string; county?: string; state?: string;
    osm_id?: number; osm_type?: string; osm_value?: string; type?: string;
  };
}

type Place = Omit<MapPlaceSuggestion, "nearestStop" | "distanceToStopMeters">;
const PHOTON_URL = import.meta.env.VITE_PHOTON_URL?.trim() || "https://photon.komoot.io/api/";
const TIMEOUT_MS = 6_000;
const CACHE_TTL_MS = 300_000;
const MAX_QUERIES = 50;
const CACHE = new Map<string, { expires: number; places: Place[] }>();

export async function searchNearbyMapPlaces(
  queryText: string, stops: readonly StopZoneItem[], signal?: AbortSignal, region?: NigeriaStateMeta,
): Promise<MapPlaceSuggestion[]> {
  const query = queryText.trim();
  if (query.length < 3 || signal?.aborted) return [];
  const url = new URL(PHOTON_URL, window.location.href);
  url.searchParams.set("q", query);
  url.searchParams.set("countrycode", "NG");
  url.searchParams.set("limit", "10");
  if (region) {
    url.searchParams.set("lon", String(region.centerLon));
    url.searchParams.set("lat", String(region.centerLat));
    url.searchParams.set("zoom", "9");
  }
  const places = await lookup(url.href, query, signal);
  return places.map((place) => ({ ...place, ...nearbyStop(place, stops) }));
}

export function placePin(place: MapPlaceSuggestion): CustomEndpointPin {
  return {
    label: place.label, longitude: place.longitude, latitude: place.latitude,
    nearestStopSlug: place.nearestStop?.slug ?? "",
  };
}

async function lookup(url: string, query: string, signal?: AbortSignal): Promise<Place[]> {
  const cached = CACHE.get(url);
  if (cached && cached.expires > Date.now()) return cached.places;
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = globalThis.setTimeout(cancel, TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error("Map search unavailable");
    const payload = await response.json() as { features?: PhotonFeature[] };
    if (!Array.isArray(payload?.features)) throw new Error("Invalid map search response");
    if (controller.signal.aborted) throw new Error("Map search interrupted");
    const places = rankPlaces(payload.features, query);
    if (CACHE.size >= MAX_QUERIES) CACHE.delete(CACHE.keys().next().value!);
    CACHE.set(url, { expires: Date.now() + CACHE_TTL_MS, places });
    return places;
  } finally {
    globalThis.clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
  }
}

function rankPlaces(features: PhotonFeature[], query: string): Place[] {
  const needle = normalizePlaceText(query);
  const places: Place[] = [];
  for (const feature of features) {
    const place = parsePlace(feature);
    if (!place) continue;
    const duplicate = places.some((prior) =>
      normalizePlaceText(prior.label) === normalizePlaceText(place.label) &&
      haversineDistanceMeters(prior.latitude, prior.longitude, place.latitude, place.longitude) <= 50,
    );
    if (!duplicate) places.push(place);
  }
  // Keep Photon's location bias and prominence within each tier.
  const exact = (place: Place) => Number(normalizePlaceText(place.label) === needle);
  return places.sort((left, right) => exact(right) - exact(left));
}

function parsePlace(feature: PhotonFeature): Place | null {
  const props = feature?.properties;
  const coordinates = feature?.geometry?.coordinates;
  if (props?.countrycode?.toUpperCase() !== "NG" || !Array.isArray(coordinates)) return null;
  const [longitude, latitude] = coordinates;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < 4 || latitude > 14 || longitude < 2.5 || longitude > 15) return null;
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
    label, areaHint, latitude, longitude,
  };
}

function nearbyStop(place: Place, stops: readonly StopZoneItem[]) {
  let nearestStop: StopZoneItem | null = null;
  let closest = 700;
  for (const stop of stops) {
    const meters = haversineDistanceMeters(place.latitude, place.longitude, stop.latitude, stop.longitude);
    if (meters > closest) continue;
    closest = meters;
    nearestStop = stop;
  }
  return { nearestStop, distanceToStopMeters: nearestStop ? Math.round(closest) : null };
}
