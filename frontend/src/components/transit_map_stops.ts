import { haversineDistanceMeters } from "../domain/offline_router";
import { NIGERIA_STATES, type NigeriaStateMeta } from "../packs/nigeria_states";
import type { StopZoneItem } from "../types";

const PIN_ZONES = {
  street: "Street Map",
  gps: "GPS",
  origin: "Pinned start",
  destination: "Pinned destination",
};

type PinSource = keyof typeof PIN_ZONES;
export type MapStop = StopZoneItem & { readonly pinSource?: PinSource };

export function pinDetails(name: string, pinSource: PinSource, longitude: number, latitude: number) {
  return {
    name,
    pinSource,
    zone_name: PIN_ZONES[pinSource],
    longitude,
    latitude,
    boarding_hint: pinSource === "street"
      ? "Use this point as your start or destination."
      : `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`,
  };
}

export function matchesStateView(stop: MapStop, state: NigeriaStateMeta): boolean {
  const code = seededStateCode(stop);
  if (code) return code === state.code;

  // Unlabelled community stops and route pins use the view radius, not a state boundary.
  return haversineDistanceMeters(
    state.centerLat, state.centerLon, stop.latitude, stop.longitude,
  ) <= state.radiusKm * 1000;
}

function seededStateCode(stop: MapStop): string | undefined {
  if (stop.pack_id === "ng-rivers-ph") return "rivers";
  if (stop.pack_id === "ng-abia-umuahia") return "abia";
  if (stop.pack_id === "ng-rivers-abia-corridor") {
    // Aba Road in Port Harcourt is distinct from the corridor's Aba city stops.
    if (/^(Port Harcourt|Aba Road)\b/i.test(stop.zone_name)) return "rivers";
    if (/^(Aba|Umuahia)\b/i.test(stop.zone_name)) return "abia";
  }
  const zone = stop.zone_name.trim().toLowerCase();
  return NIGERIA_STATES.find(({ label, primaryHubSlug }) => {
    const prefix = label.toLowerCase();
    return stop.slug === primaryHubSlug || zone === prefix || zone.startsWith(`${prefix} `);
  })?.code;
}
