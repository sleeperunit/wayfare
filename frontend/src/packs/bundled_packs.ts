import umuahiaRaw from "@packs/ng-abia-umuahia.json";
import nationwideRaw from "@packs/ng-nationwide-states.json";
import corridorRaw from "@packs/ng-rivers-abia-corridor.json";
import phRaw from "@packs/ng-rivers-ph.json";
import type { CompiledCityPack, CorridorItem, StopZoneItem, VehicleMode } from "../types";

interface RawPackFile {
  readonly pack_id: string;
  readonly version: string;
  readonly display_name: string;
  readonly currency_code: string;
  readonly currency_symbol: string;
  readonly timezone: string;
  readonly landmarks: readonly {
    readonly slug: string;
    readonly name: string;
    readonly aliases: readonly string[];
    readonly latitude: number;
    readonly longitude: number;
    readonly zone_name: string;
    readonly boarding_hint: string;
  }[];
  readonly seed_corridors: readonly {
    readonly slug: string;
    readonly origin_slug: string;
    readonly destination_slug: string;
    readonly intermediate_stop_slugs: readonly string[];
    readonly callout_label: string;
    readonly vehicle_modes: readonly string[];
    readonly coordinates: readonly number[][];
    readonly off_peak_fare_min: number;
    readonly off_peak_fare_max: number;
    readonly peak_fare_min: number;
    readonly peak_fare_max: number;
    readonly headway_minutes: number;
    readonly estimated_minutes: number;
  }[];
}

function adaptRawPack(rawPack: RawPackFile): CompiledCityPack {
  const stops: StopZoneItem[] = rawPack.landmarks.map((landmark) => ({
    slug: landmark.slug,
    name: landmark.name,
    aliases: landmark.aliases,
    zone_name: landmark.zone_name,
    boarding_hint: landmark.boarding_hint,
    latitude: landmark.latitude,
    longitude: landmark.longitude,
    pack_id: rawPack.pack_id,
  }));
  const corridors: CorridorItem[] = rawPack.seed_corridors.map((corridor) => ({
    slug: corridor.slug,
    origin_slug: corridor.origin_slug,
    destination_slug: corridor.destination_slug,
    intermediate_stop_slugs: corridor.intermediate_stop_slugs,
    callout_label: corridor.callout_label,
    vehicle_modes: corridor.vehicle_modes as VehicleMode[],
    coordinates: corridor.coordinates.map(
      (pair) => [pair[0] ?? 0, pair[1] ?? 0] as readonly [number, number],
    ),
    off_peak_fare_min: corridor.off_peak_fare_min,
    off_peak_fare_max: corridor.off_peak_fare_max,
    peak_fare_min: corridor.peak_fare_min,
    peak_fare_max: corridor.peak_fare_max,
    headway_minutes: corridor.headway_minutes,
    estimated_minutes: corridor.estimated_minutes,
    verification_status: "seeded",
    confidence_score: 0.75,
  }));
  return {
    pack_id: rawPack.pack_id,
    version: rawPack.version,
    display_name: rawPack.display_name,
    currency_code: rawPack.currency_code,
    currency_symbol: rawPack.currency_symbol,
    timezone: rawPack.timezone,
    stops,
    corridors,
  };
}

export const BUNDLED_CITY_PACKS: readonly CompiledCityPack[] = [
  adaptRawPack(phRaw as unknown as RawPackFile),
  adaptRawPack(umuahiaRaw as unknown as RawPackFile),
  adaptRawPack(corridorRaw as unknown as RawPackFile),
  adaptRawPack(nationwideRaw as unknown as RawPackFile),
];
