import { resolveStopMatches, type CustomEndpointPin } from "../domain/offline_router";
import type { RouteSelection } from "../storage/route_selection";
import type { ItineraryResult, StopZoneItem } from "../types";
import type { AskQuestionInput } from "./client";
import { searchNearbyMapPlaces } from "./geocoder";
import type { LonLatPair } from "./road_snapper";

interface FareEndpoint {
  readonly label: string;
  readonly coordinates: LonLatPair | null;
  readonly zone?: string;
  readonly packId?: string;
}

export async function resolveSearchPins(
  route: RouteSelection, stops: readonly StopZoneItem[], signal: AbortSignal,
): Promise<RouteSelection> {
  const [originPin, destinationPin] = await Promise.all([
    resolvePin(route.originQuery, route.originPin, stops, signal),
    resolvePin(route.destinationQuery, route.destinationPin, stops, signal),
  ]);
  return { ...route, originPin, destinationPin };
}

export function fareEndpoints(
  route: RouteSelection, stops: readonly StopZoneItem[], itinerary: ItineraryResult | null,
) {
  // A search alias can match several hubs. Use the actual route's endpoints for both actions.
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
): Promise<CustomEndpointPin | null> {
  if (pin || !navigator.onLine || resolveStopMatches(stops, query, 1).length) return pin;
  const [place] = await searchNearbyMapPlaces(query, stops, signal);
  return place ? {
    label: query.trim(), latitude: place.latitude, longitude: place.longitude,
    nearestStopSlug: place.nearestStop.slug,
  } : null;
}

function resolveFareEndpoint(
  stops: readonly StopZoneItem[], query: string, pin: CustomEndpointPin | null, slug?: string,
): FareEndpoint {
  const routedStop = slug ? stops.find((stop) => stop.slug === slug) : undefined;
  if (pin && !routedStop) {
    const hub = stops.find((stop) => stop.slug === pin.nearestStopSlug);
    return {
      label: pin.label, coordinates: [pin.longitude, pin.latitude],
      zone: hub?.slug, packId: hub?.pack_id,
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
  if (!start || !end || !origin.packId || !origin.zone || !destination.zone) return null;
  if (start[0] === end[0] && start[1] === end[1]) return null;
  return {
    pack_id: origin.packId,
    origin_label: origin.label,
    destination_label: destination.label,
    origin_latitude: start[1], origin_longitude: start[0],
    destination_latitude: end[1], destination_longitude: end[0],
    target_zone_slugs: [...new Set([origin.zone, destination.zone])],
  };
}
