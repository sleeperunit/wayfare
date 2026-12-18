import type { CompiledCityPack, CorridorItem, RouteLegOption, StopZoneItem } from "../types";

export interface GraphEdge {
  readonly leg: RouteLegOption;
  readonly distanceMeters: number;
  readonly source: "corridor" | "community_traced" | "inferred";
}

interface ScopedCorridor {
  readonly corridor: CorridorItem;
  readonly packStopSlugs: ReadonlySet<string>;
}

interface CorridorStop {
  readonly stop: StopZoneItem;
  readonly vertexIndex: number;
}

interface CorridorChain {
  readonly corridor: CorridorItem;
  readonly stops: readonly CorridorStop[];
  readonly cumulativeMeters: readonly number[];
}

type TransitByOrigin = Map<string, Map<string, GraphEdge>>;
export type Adjacency = ReadonlyMap<string, readonly GraphEdge[]>;

const EARTH_RADIUS_METERS = 6_371_000;
const MAX_WALK_TRANSFER_METERS = 450;
const INTERMEDIATE_STOP_SNAP_METERS = 25;
const MIN_MEASURABLE_ROAD_METERS = 10;
const MIN_SEGMENT_FRACTION = 0.08;
const MIN_SEGMENT_MINUTES = 4;
const FARE_INCREMENT = 50;
export const WALK_METERS_PER_MINUTE = 75;
export const MAX_PIN_WALK_METERS = 700;

export function haversineDistanceMeters(
  originLat: number,
  originLon: number,
  targetLat: number,
  targetLon: number,
): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const phiOrigin = toRad(originLat);
  const phiTarget = toRad(targetLat);
  const deltaPhi = toRad(targetLat - originLat);
  const deltaLambda = toRad(targetLon - originLon);
  const halfChord =
    Math.sin(deltaPhi / 2) ** 2 +
    Math.cos(phiOrigin) * Math.cos(phiTarget) * Math.sin(deltaLambda / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(halfChord), Math.sqrt(1 - halfChord));
}

export function polylineDistanceMeters(
  coordinates: readonly (readonly [number, number])[],
): number {
  let total = 0;
  for (let index = 1; index < coordinates.length; index += 1) {
    total += stepDistanceMeters(coordinates, index);
  }
  return total;
}

export function collectStopsAndScopedCorridors(packs: readonly CompiledCityPack[]): {
  readonly stopBySlug: Map<string, StopZoneItem>;
  readonly scopedCorridors: ScopedCorridor[];
} {
  const stopBySlug = new Map<string, StopZoneItem>();
  const scopedCorridors: ScopedCorridor[] = [];
  for (const pack of packs) {
    const packStopSlugs = new Set<string>();
    for (const stop of pack.stops) {
      packStopSlugs.add(stop.slug);
      const existing = stopBySlug.get(stop.slug);
      const merged = existing
        ? { ...existing, aliases: Array.from(new Set([...existing.aliases, ...stop.aliases])) }
        : stop;
      stopBySlug.set(stop.slug, merged);
    }
    for (const corridor of pack.corridors) {
      scopedCorridors.push({ corridor, packStopSlugs });
    }
  }
  return { stopBySlug, scopedCorridors };
}

export function buildAdjacency(
  stopBySlug: ReadonlyMap<string, StopZoneItem>,
  scopedCorridors: readonly ScopedCorridor[],
): Adjacency {
  const transit: TransitByOrigin = new Map();
  for (const slug of stopBySlug.keys()) {
    transit.set(slug, new Map());
  }
  for (const scoped of scopedCorridors) {
    const chain = buildCorridorChain(scoped, stopBySlug);
    if (chain) addCorridorSegments(transit, chain);
  }
  const adjacency = new Map<string, GraphEdge[]>();
  for (const [slug, outgoing] of transit) {
    adjacency.set(slug, Array.from(outgoing.values()));
  }
  addMissingReturnEdges(transit, adjacency, stopBySlug);
  addWalkingTransfers(adjacency, Array.from(stopBySlug.values()));
  return adjacency;
}

function buildCorridorChain(
  { corridor, packStopSlugs }: ScopedCorridor,
  stopBySlug: ReadonlyMap<string, StopZoneItem>,
): CorridorChain | null {
  const origin = stopBySlug.get(corridor.origin_slug);
  const destination = stopBySlug.get(corridor.destination_slug);
  if (!origin || !destination) return null;
  const intermediate = declaredStops(corridor, packStopSlugs, stopBySlug);
  return {
    corridor,
    stops: [
      { stop: origin, vertexIndex: 0 },
      ...intermediate,
      { stop: destination, vertexIndex: Math.max(1, corridor.coordinates.length - 1) },
    ],
    cumulativeMeters: cumulativePolylineMeters(corridor.coordinates),
  };
}

function declaredStops(
  corridor: CorridorItem, packStopSlugs: ReadonlySet<string>, stopBySlug: ReadonlyMap<string, StopZoneItem>,
): CorridorStop[] {
  if (corridor.verification_status === "community_traced") return [];
  const seen = new Set([corridor.origin_slug, corridor.destination_slug]);
  const intermediate: CorridorStop[] = [];
  let vertexIndex = 0;
  for (const slug of corridor.intermediate_stop_slugs ?? []) {
    const stop = stopBySlug.get(slug);
    if (!stop || !packStopSlugs.has(slug) || seen.has(slug)) return [];
    seen.add(slug);
    vertexIndex = nextStopVertex(stop, corridor.coordinates, vertexIndex + 1);
    if (vertexIndex < 0) return [];
    intermediate.push({ stop, vertexIndex });
  }
  return intermediate;
}

function nextStopVertex(stop: StopZoneItem, coordinates: CorridorItem["coordinates"], start: number): number {
  for (let index = start; index < coordinates.length - 1; index += 1) {
    const [lon, lat] = coordinates[index]!;
    if (haversineDistanceMeters(stop.latitude, stop.longitude, lat, lon) <= INTERMEDIATE_STOP_SNAP_METERS) return index;
  }
  return -1;
}

function cumulativePolylineMeters(coordinates: CorridorItem["coordinates"]): number[] {
  const totals = [0];
  for (let index = 1; index < coordinates.length; index += 1) {
    totals.push(totals[index - 1]! + stepDistanceMeters(coordinates, index));
  }
  return totals;
}

function stepDistanceMeters(coordinates: CorridorItem["coordinates"], index: number): number {
  const previous = coordinates[index - 1];
  const current = coordinates[index];
  if (!previous || !current) return 0;
  return haversineDistanceMeters(previous[1], previous[0], current[1], current[0]);
}

function addCorridorSegments(transit: TransitByOrigin, chain: CorridorChain): void {
  for (let start = 0; start < chain.stops.length - 1; start += 1) {
    const outgoing = transit.get(chain.stops[start]!.stop.slug)!;
    for (let end = start + 1; end < chain.stops.length; end += 1) {
      addSegment(outgoing, chain, start, end);
    }
  }
}

function addSegment(
  outgoing: Map<string, GraphEdge>,
  chain: CorridorChain,
  start: number,
  end: number,
): void {
  const { corridor, stops } = chain;
  const origin = stops[start]!;
  const destination = stops[end]!;
  const existing = outgoing.get(destination.stop.slug);
  const isFullSpan = start === 0 && end === stops.length - 1;
  // Inferred slices only fill gaps. A full community trace takes precedence over other spans.
  if (existing && !isFullSpan) return;
  const source = segmentSource(corridor, isFullSpan);
  if (existing?.source === "community_traced" && source !== "community_traced") return;

  const fraction = isFullSpan ? null : segmentFraction(chain, start, end);
  const leg = transitLeg(corridor, origin, destination, fraction);
  const waypoints = stops.slice(start, end + 1).map(({ stop }) => [stop.longitude, stop.latitude] as const);
  outgoing.set(destination.stop.slug, {
    leg: {
      ...leg,
      isInferred: !isFullSpan || !leg.vehicleModes.length,
      roadWaypoints: source === "community_traced" ? undefined : waypoints,
    },
    distanceMeters: polylineDistanceMeters(leg.coordinates),
    source,
  });
}

function segmentSource(corridor: CorridorItem, isFullSpan: boolean): GraphEdge["source"] {
  if (!isFullSpan) return "inferred";
  return corridor.verification_status === "community_traced" ? "community_traced" : "corridor";
}

function segmentFraction(chain: CorridorChain, start: number, end: number): number {
  const { cumulativeMeters, stops } = chain;
  const totalMeters = cumulativeMeters.at(-1)!;
  const fromVertex = stops[start]!.vertexIndex;
  const toVertex = stops[end]!.vertexIndex;
  if (totalMeters <= MIN_MEASURABLE_ROAD_METERS || toVertex <= fromVertex) {
    return (end - start) / (stops.length - 1);
  }
  const meters = cumulativeMeters[toVertex]! - cumulativeMeters[fromVertex]!;
  return Math.max(MIN_SEGMENT_FRACTION, Math.min(1, meters / totalMeters));
}

function transitLeg(
  corridor: CorridorItem,
  origin: CorridorStop,
  destination: CorridorStop,
  fraction: number | null,
): RouteLegOption {
  const coordinates = corridor.coordinates.slice(origin.vertexIndex, destination.vertexIndex + 1);
  const fareMin = fraction === null
    ? corridor.off_peak_fare_min
    : roundFare(corridor.off_peak_fare_min * fraction);
  const fareMax = fraction === null
    ? corridor.peak_fare_max
    : Math.max(fareMin, roundFare(corridor.peak_fare_max * fraction));
  return {
    legKind: "transit",
    originSlug: origin.stop.slug,
    originName: origin.stop.name,
    destinationSlug: destination.stop.slug,
    destinationName: destination.stop.name,
    corridorSlug: corridor.slug,
    calloutLabel: corridor.callout_label,
    vehicleModes: corridor.vehicle_modes,
    fareMin,
    fareMax,
    estimatedMinutes: fraction === null
      ? corridor.estimated_minutes
      : Math.max(MIN_SEGMENT_MINUTES, Math.round(corridor.estimated_minutes * fraction)),
    boardingHint: origin.stop.boarding_hint,
    coordinates: coordinates.length >= 2 ? coordinates : stopPair(origin.stop, destination.stop),
  };
}

function roundFare(rawFare: number): number {
  if (rawFare <= 0) return 0;
  return Math.max(FARE_INCREMENT, Math.round(rawFare / FARE_INCREMENT) * FARE_INCREMENT);
}

function stopPair(origin: StopZoneItem, destination: StopZoneItem): RouteLegOption["coordinates"] {
  return [
    [origin.longitude, origin.latitude],
    [destination.longitude, destination.latitude],
  ];
}

function addMissingReturnEdges(
  transit: TransitByOrigin,
  adjacency: Map<string, GraphEdge[]>,
  stopBySlug: ReadonlyMap<string, StopZoneItem>,
): void {
  for (const outgoing of transit.values()) {
    for (const { leg, distanceMeters } of outgoing.values()) {
      if (transit.get(leg.destinationSlug)!.has(leg.originSlug)) continue;
      const returnOrigin = stopBySlug.get(leg.destinationSlug)!;
      const endpoints = stopPair(returnOrigin, stopBySlug.get(leg.originSlug)!);
      adjacency.get(returnOrigin.slug)!.push({
        source: "inferred",
        distanceMeters,
        leg: {
          ...leg,
          originSlug: returnOrigin.slug,
          originName: returnOrigin.name,
          destinationSlug: leg.originSlug,
          destinationName: leg.originName,
          calloutLabel: "",
          boardingHint: returnOrigin.boarding_hint,
          corridorSlug: null,
          isInferred: true,
          roadWaypoints: endpoints,
          coordinates: endpoints,
        },
      });
    }
  }
}

function addWalkingTransfers(
  adjacency: Map<string, GraphEdge[]>,
  stops: readonly StopZoneItem[],
): void {
  for (let first = 0; first < stops.length; first += 1) {
    const origin = stops[first]!;
    for (let second = first + 1; second < stops.length; second += 1) {
      const target = stops[second]!;
      const meters = haversineDistanceMeters(
        origin.latitude,
        origin.longitude,
        target.latitude,
        target.longitude,
      );
      if (meters < 1 || meters > MAX_WALK_TRANSFER_METERS) continue;
      adjacency.get(origin.slug)!.push(makeWalkEdge(origin, target, meters));
      adjacency.get(target.slug)!.push(makeWalkEdge(target, origin, meters));
    }
  }
}

function makeWalkEdge(origin: StopZoneItem, target: StopZoneItem, distanceMeters: number): GraphEdge {
  const walkMinutes = Math.max(1, Math.round(distanceMeters / WALK_METERS_PER_MINUTE));
  return {
    source: "inferred",
    distanceMeters,
    leg: {
      legKind: "walk_transfer",
      originSlug: origin.slug,
      originName: origin.name,
      destinationSlug: target.slug,
      destinationName: target.name,
      corridorSlug: null,
      calloutLabel: "",
      vehicleModes: ["walk"],
      fareMin: 0,
      fareMax: 0,
      estimatedMinutes: walkMinutes,
      boardingHint: `About ${Math.round(distanceMeters)} m in a straight line. Check pedestrian access.`,
      coordinates: stopPair(origin, target),
    },
  };
}
