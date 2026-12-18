import { haversineDistanceMeters, resolveStopMatches, type CustomEndpointPin } from "../domain/offline_router";
import { MAX_PIN_WALK_METERS } from "../domain/offline_graph";
import { normalizePlaceText, rankStopSuggestions } from "../domain/place_matching";
import type { NigeriaStateMeta } from "../packs/nigeria_states";
import type { RouteSelection } from "../storage/route_selection";
import type { ItineraryResult, StopZoneItem } from "../types";
import type { AskQuestionInput } from "./client";
import { placePin, searchNearbyMapPlaces } from "./geocoder";
import type { LonLatPair } from "./road_snapper";

interface FareEndpoint {
  readonly label: string;
  readonly coordinates: LonLatPair | null;
  readonly zone?: string;
  readonly packId?: string;
}

export async function resolveSearchPins(
  route: RouteSelection, stops: readonly StopZoneItem[], signal: AbortSignal, region?: NigeriaStateMeta,
) {
  const [origin, destination] = await Promise.all([
    resolvePin(route.originQuery, route.originPin, stops, signal, region),
    resolvePin(route.destinationQuery, route.destinationPin, stops, signal, region),
  ]);
  return {
    route: {
      originQuery: origin.pin?.label ?? route.originQuery, originPin: origin.pin,
      destinationQuery: destination.pin?.label ?? route.destinationQuery, destinationPin: destination.pin,
    },
    hint: origin.hint ?? destination.hint,
  };
}

export function fareEndpoints(
  route: RouteSelection, stops: readonly StopZoneItem[], itinerary: ItineraryResult | null,
) {
  const origin = resolveFareEndpoint(
    stops, route.originQuery, route.originPin, itinerary?.legs[0]?.originSlug,
  );
  const destination = resolveFareEndpoint(
    stops, route.destinationQuery, route.destinationPin, itinerary?.legs.at(-1)?.destinationSlug,
  );
  return {
    origin, destination,
    question: questionFor(origin, destination),
    prefill: {
      origin: origin.label, destination: destination.label,
      originCoords: origin.coordinates, destinationCoords: destination.coordinates,
    },
  };
}

async function resolvePin(
  query: string, pin: CustomEndpointPin | null, stops: readonly StopZoneItem[], signal: AbortSignal,
  region?: NigeriaStateMeta,
): Promise<{ pin: CustomEndpointPin | null; hint?: string }> {
  if (pin || resolveStopMatches(stops, query).length) return { pin };
  const choice = `Choose a specific result for “${query.trim()}” or drop a pin on Street Map.`;
  const hasSuggestions = rankStopSuggestions(stops, query, 1).length > 0;

  try {
    const places = await searchNearbyMapPlaces(query, stops, signal, region);
    const normalized = normalizePlaceText(query);
    const exact = places.filter((place) => normalizePlaceText(place.label) === normalized ||
      place.aliases?.some((alias) => normalizePlaceText(alias) === normalized));
    if (exact.length === 1 && exact[0]?.needsPinCheck) {
      return { pin: null, hint: "This pin is far from other listings in the same city. Check the location before selecting it." };
    }
    if (exact.length === 1 && exact[0]?.isHistorical) {
      return { pin: null, hint: "This school was listed in 2020. Check the location before selecting it." };
    }
    if (!hasSuggestions && exact.length === 1) return { pin: placePin(exact[0]!) };
    if (places.length || hasSuggestions) return { pin: null, hint: choice };
    const hint = navigator.onLine ? `No match for “${query.trim()}”. Add the city or drop a pin.`
      : "No saved stop or place found. Go online or download places in Settings.";
    return { pin: null, hint };
  } catch {
    return { pin: null, hint: "Map search unavailable. Retry or choose a saved stop." };
  }
}

function resolveFareEndpoint(
  stops: readonly StopZoneItem[], query: string, pin: CustomEndpointPin | null, slug?: string,
): FareEndpoint {
  const routedStop = slug ? stops.find((stop) => stop.slug === slug) : undefined;
  if (pin && !routedStop) {
    const hub = stops.find((stop) => stop.slug === pin.nearestStopSlug && haversineDistanceMeters(
      pin.latitude, pin.longitude, stop.latitude, stop.longitude,
    ) <= MAX_PIN_WALK_METERS);
    return {
      label: pin.label, coordinates: [pin.longitude, pin.latitude],
      zone: hub?.slug, packId: hub?.pack_id ?? "ng-nationwide",
    };
  }
  const stop = routedStop ?? resolveStopMatches(stops, query, 1)[0];
  if (!stop) return { label: query.trim(), coordinates: null };
  return {
    label: stop.name, coordinates: [stop.longitude, stop.latitude], zone: stop.slug, packId: stop.pack_id,
  };
}

function questionFor(origin: FareEndpoint, destination: FareEndpoint): AskQuestionInput | null {
  const start = origin.coordinates;
  const end = destination.coordinates;
  if (!start || !end || !origin.packId) return null;
  if (start[0] === end[0] && start[1] === end[1]) return null;
  return {
    pack_id: origin.packId,
    origin_label: origin.label,
    destination_label: destination.label,
    origin_latitude: start[1], origin_longitude: start[0],
    destination_latitude: end[1], destination_longitude: end[0],
    target_zone_slugs: [...new Set([origin.zone, destination.zone].filter((zone) => zone !== undefined))],
  };
}
