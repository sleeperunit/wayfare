import { haversineDistanceMeters } from "../domain/offline_router";
import type { StopZoneItem } from "../types";

export interface MapPlaceSuggestion {
  readonly id: string;
  readonly label: string;
  readonly areaHint: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly nearestStop: StopZoneItem;
  readonly distanceToStopMeters: number;
}

const NIGERIA_BBOX = "2.66,4.24,14.68,13.90";
const MAX_CONNECTOR_METERS = 350_000;
const GEOCODING_TIMEOUT_MS = 6_000;

export function formatNearestStopHint(place: MapPlaceSuggestion): string {
  if (place.distanceToStopMeters < 220) {
    return `At ${place.nearestStop.name}`;
  }
  const km = (place.distanceToStopMeters / 1000).toFixed(1);
  return `${km} km from ${place.nearestStop.name}`;
}

export async function searchNearbyMapPlaces(
  queryText: string,
  stops: readonly StopZoneItem[],
  signal?: AbortSignal,
): Promise<MapPlaceSuggestion[]> {
  const trimmed = queryText.trim();
  if (trimmed.length < 3 || stops.length === 0) {
    return [];
  }
  const controller = new AbortController();
  if (signal?.aborted) return [];
  const cancel = (): void => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = globalThis.setTimeout(cancel, GEOCODING_TIMEOUT_MS);
  try {
    const matches = await queryPhoton(trimmed, stops, controller.signal);
    if (matches.length > 0 || controller.signal.aborted) return matches;
    return await queryNominatim(trimmed, stops, controller.signal);
  } finally {
    globalThis.clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
  }
}

async function queryPhoton(
  query: string,
  stops: readonly StopZoneItem[],
  signal?: AbortSignal,
): Promise<MapPlaceSuggestion[]> {
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&bbox=${NIGERIA_BBOX}&limit=7`;
    const response = await fetch(url, { signal });
    if (!response.ok) {
      return [];
    }
    const payload = (await response.json()) as {
      features?: Array<{
        geometry?: { coordinates?: [number, number] };
        properties?: {
          osm_id?: number;
          name?: string;
          street?: string;
          district?: string;
          city?: string;
          state?: string;
        };
      }>;
    };
    const results: MapPlaceSuggestion[] = [];
    const seenLabels = new Set<string>();
    for (const feat of payload.features ?? []) {
      const coords = feat.geometry?.coordinates;
      const props = feat.properties;
      if (!coords || coords.length < 2 || !props) continue;
      const primary = props.name || props.street;
      if (!primary) continue;
      const area = props.district || props.city || props.state || "Nearby area";
      const key = `${primary.toLowerCase()}|${area.toLowerCase()}`;
      if (seenLabels.has(key)) continue;
      const paired = attachClosestStop(
        `photon-${props.osm_id ?? key}`,
        primary,
        area,
        coords[1],
        coords[0],
        stops,
      );
      if (paired) {
        seenLabels.add(key);
        results.push(paired);
      }
    }
    return results.slice(0, 4);
  } catch {
    return [];
  }
}

async function queryNominatim(
  query: string,
  stops: readonly StopZoneItem[],
  signal?: AbortSignal,
): Promise<MapPlaceSuggestion[]> {
  try {
    const url =
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=ng` +
      `&viewbox=2.66,13.90,14.68,4.24&q=${encodeURIComponent(query)}`;
    const response = await fetch(url, { signal });
    if (!response.ok) {
      return [];
    }
    const items = (await response.json()) as Array<{
      place_id: number;
      lat: string;
      lon: string;
      name?: string;
      display_name: string;
    }>;
    const results: MapPlaceSuggestion[] = [];
    for (const item of items) {
      const parts = item.display_name.split(",").map((part) => part.trim());
      const primary = item.name || parts[0] || query;
      const area = parts[1] || "Nearby area";
      const paired = attachClosestStop(
        `nom-${item.place_id}`,
        primary,
        area,
        Number(item.lat),
        Number(item.lon),
        stops,
      );
      if (paired) {
        results.push(paired);
      }
    }
    return results.slice(0, 4);
  } catch {
    return [];
  }
}

function attachClosestStop(
  id: string,
  label: string,
  areaHint: string,
  latitude: number,
  longitude: number,
  stops: readonly StopZoneItem[],
): MapPlaceSuggestion | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return null;
  }
  let closest = stops[0]!;
  let bestMeters = Number.POSITIVE_INFINITY;
  for (const stop of stops) {
    const meters = haversineDistanceMeters(latitude, longitude, stop.latitude, stop.longitude);
    if (meters < bestMeters) {
      bestMeters = meters;
      closest = stop;
    }
  }
  if (bestMeters > MAX_CONNECTOR_METERS) {
    return null;
  }
  return {
    id,
    label,
    areaHint,
    latitude,
    longitude,
    nearestStop: closest,
    distanceToStopMeters: Math.round(bestMeters),
  };
}
