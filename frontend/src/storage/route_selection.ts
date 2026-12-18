import type { CustomEndpointPin } from "../domain/offline_router";

export interface RouteSelection {
  readonly originQuery: string;
  readonly destinationQuery: string;
  readonly originPin: CustomEndpointPin | null;
  readonly destinationPin: CustomEndpointPin | null;
}

const LAST_ROUTE_STORAGE_KEY = "wayfare-last-route";
const INITIAL_ROUTE: RouteSelection = {
  originQuery: "Rumuokoro Junction",
  destinationQuery: "Waterlines Junction",
  originPin: null,
  destinationPin: null,
};

export function loadLastRoute(): RouteSelection {
  try {
    const raw = window.localStorage.getItem(LAST_ROUTE_STORAGE_KEY);
    if (!raw) return INITIAL_ROUTE;
    const saved = JSON.parse(raw) as Partial<RouteSelection>;
    const originQuery = saved.originQuery?.trim();
    const destinationQuery = saved.destinationQuery?.trim();
    if (!originQuery || !destinationQuery) return INITIAL_ROUTE;
    return {
      originQuery, destinationQuery,
      originPin: validPin(saved.originPin, originQuery),
      destinationPin: validPin(saved.destinationPin, destinationQuery),
    };
  } catch {
    return INITIAL_ROUTE;
  }
}

export function saveLastRoute(route: RouteSelection): void {
  try {
    window.localStorage.setItem(LAST_ROUTE_STORAGE_KEY, JSON.stringify(route));
  } catch {
    // Private browsing can disable storage without disabling routing.
  }
}

function validPin(pin: CustomEndpointPin | null | undefined, label: string): CustomEndpointPin | null {
  if (!pin || pin.label !== label || typeof pin.nearestStopSlug !== "string") return null;
  if (!Number.isFinite(pin.latitude) || !Number.isFinite(pin.longitude)) return null;
  return Math.abs(pin.latitude) <= 90 && Math.abs(pin.longitude) <= 180 ? pin : null;
}
