import type { CompiledCityPack, ItineraryResult, RouteLegOption, StopZoneItem } from "../types";
import {
  type Adjacency,
  buildAdjacency,
  collectStopsAndScopedCorridors,
  type GraphEdge,
  haversineDistanceMeters,
  polylineDistanceMeters,
  WALK_METERS_PER_MINUTE,
} from "./offline_graph";

export { haversineDistanceMeters, polylineDistanceMeters };

export interface CustomEndpointPin {
  readonly label: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly nearestStopSlug: string;
}

export interface CustomEndpointsInput {
  readonly originPin?: CustomEndpointPin | null;
  readonly destinationPin?: CustomEndpointPin | null;
  readonly directRoadCoordinates?: readonly (readonly [number, number])[];
}

interface RouteEndpoint {
  readonly hub: StopZoneItem;
  readonly slugs: readonly string[];
  readonly name: string;
  readonly pin: CustomEndpointPin | null;
}

interface QueueNode {
  readonly cost: number;
  readonly slug: string;
  readonly path: GraphEdge[];
}

type RoadCoordinates = RouteLegOption["coordinates"];
type PathCost = (edge: GraphEdge, isTransfer: boolean) => number;
type StrategyLabel = "Direct" | "Connecting route" | "Estimated route";

const ROUTE_MATCH_LIMIT = 3;
const METERS_PER_KM = 1_000;
const TRACE_COST_FACTOR = 0.55;
const DISTANCE_COST_PER_KM = 0.45;
const TRANSFER_COST = 5;
const STITCH_DISTANCE_COST_PER_KM = 0.5;
const STITCH_TRANSFER_COST = 4;
const MIN_PIN_DISTANCE_METERS = 60;
const MAX_PIN_WALK_METERS = 700;
const MIN_PIN_WALK_MINUTES = 2;
const MAX_HUB_DETOUR_RATIO = 1.45;
const PIN_SLUG_LENGTH = 36;
const LOCAL_TRANSIT_KM = 8;
const INTERCITY_TRANSIT_KM = 35;
const SHORT_TRIP_KM = 18;
const SHORT_TRIP_MINUTES_PER_KM = 2.2;
const LONG_TRIP_MINUTES_PER_KM = 1.05;
const LONG_TRIP_BASE_MINUTES = 12;
const MIN_TRANSIT_MINUTES = 5;
const MAX_TRANSIT_MINUTES = 960;

export function resolveStopMatches(
  stops: readonly StopZoneItem[],
  queryText: string,
  limit = 4,
): StopZoneItem[] {
  const normalized = normalizePlaceText(queryText);
  if (!normalized) {
    return [];
  }
  const queryTokens = normalized.split(" ").filter((tok) => tok.length >= 2);
  const scored: { score: number; stop: StopZoneItem }[] = [];
  for (const stop of stops) {
    const candidates = [
      normalizePlaceText(stop.slug),
      normalizePlaceText(stop.name),
      normalizePlaceText(stop.zone_name),
      ...stop.aliases.map((alias) => normalizePlaceText(alias)),
    ];
    let bestScore = 0;
    for (const candidate of candidates) {
      bestScore = Math.max(bestScore, scoreSingleStopCandidate(candidate, normalized, queryTokens));
    }
    if (bestScore > 0) {
      scored.push({ score: bestScore, stop });
    }
  }
  if (scored.length === 0) {
    return [];
  }
  scored.sort(
    (left, right) => right.score - left.score || left.stop.name.localeCompare(right.stop.name),
  );
  const topScore = scored[0]!.score;
  const minAllowedScore = topScore >= 90 ? 90 : Math.max(1, topScore - 15);
  return scored
    .filter((entry) => entry.score >= minAllowedScore)
    .slice(0, limit)
    .map((entry) => entry.stop);
}

export function stitchRoadCoordinatesBetweenStops(
  packs: readonly CompiledCityPack[],
  originSlug: string,
  destinationSlug: string,
): (readonly [number, number])[] {
  if (!originSlug || !destinationSlug || originSlug === destinationSlug) return [];
  const { stopBySlug, scopedCorridors } = collectStopsAndScopedCorridors(packs);
  const path = runDijkstra(
    [originSlug],
    new Set([destinationSlug]),
    buildAdjacency(stopBySlug, scopedCorridors),
    (edge, isTransfer) =>
      edge.leg.estimatedMinutes +
      (edge.distanceMeters / METERS_PER_KM) * STITCH_DISTANCE_COST_PER_KM +
      (isTransfer ? STITCH_TRANSFER_COST : 0),
  );
  return stitchEdgeCoordinates(path);
}

export function findOfflineItineraries(
  packs: readonly CompiledCityPack[],
  originQuery: string,
  destinationQuery: string,
  customEndpoints?: CustomEndpointsInput,
): ItineraryResult[] {
  const { stopBySlug, scopedCorridors } = collectStopsAndScopedCorridors(packs);
  const stops = Array.from(stopBySlug.values());
  const origin = resolveEndpoint(stops, originQuery, customEndpoints?.originPin);
  const destination = resolveEndpoint(stops, destinationQuery, customEndpoints?.destinationPin);
  if (!origin || !destination) return [];

  const findHubPath = (): GraphEdge[] => {
    const destinationSlugs = new Set(destination.slugs);
    if (destinationSlugs.has(origin.hub.slug)) return [];
    const adjacency = buildAdjacency(stopBySlug, scopedCorridors);
    const direct = findDirectPriorityEdge(origin.slugs, destinationSlugs, adjacency);
    return direct ? [direct] : runDijkstra(origin.slugs, destinationSlugs, adjacency, routeCost);
  };

  if (origin.pin || destination.pin) {
    const road = customEndpoints?.directRoadCoordinates;
    const leg = estimatePinLeg(origin, destination, road, findHubPath);
    return leg ? [buildItineraryResult("Estimated route", [leg])] : [];
  }

  const path = findHubPath();
  if (path.length === 0) return [];
  return [buildItineraryResult(pathLabel(path), path.map((edge) => edge.leg))];
}

function pathLabel(path: readonly GraphEdge[]): StrategyLabel {
  if (path.length > 1) return "Connecting route";
  return path[0]!.source === "inferred" ? "Estimated route" : "Direct";
}

function normalizePlaceText(rawText: string): string {
  return rawText.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function scoreSingleStopCandidate(
  candidate: string,
  normalized: string,
  queryTokens: readonly string[],
): number {
  if (!candidate) return 0;
  if (candidate === normalized) return 100;
  const paddedCandidate = ` ${candidate} `;
  const paddedQuery = ` ${normalized} `;
  if (paddedCandidate.startsWith(paddedQuery)) return 90;
  if (paddedCandidate.includes(paddedQuery)) return 78;
  const partialScore = scorePartialMatch(candidate, normalized);
  if (partialScore > 0 || queryTokens.length < 2) return partialScore;
  const matchesTokens = queryTokens.every(
    (token) =>
      paddedCandidate.includes(` ${token} `) || (token.length >= 4 && candidate.includes(token)),
  );
  return matchesTokens ? 45 : 0;
}

function scorePartialMatch(candidate: string, normalized: string): number {
  const hasTrailingDigitContinuation =
    /[0-9]$/.test(normalized) && /^[0-9]/.test(candidate.slice(normalized.length));
  if (normalized.length >= 3 && candidate.startsWith(normalized) && !hasTrailingDigitContinuation) {
    return 70;
  }
  return normalized.length >= 4 && candidate.includes(normalized) ? 52 : 0;
}

function resolveEndpoint(
  stops: readonly StopZoneItem[],
  query: string,
  pin?: CustomEndpointPin | null,
): RouteEndpoint | undefined {
  const normalized = normalizePlaceText(query);
  if (
    pin &&
    normalizePlaceText(pin.label) === normalized &&
    !stops.some((stop) => normalizePlaceText(stop.name) === normalized)
  ) {
    const hub = stops.find((stop) => stop.slug === pin.nearestStopSlug);
    return hub && { hub, slugs: [hub.slug], name: pin.label, pin };
  }
  const matches = resolveStopMatches(stops, query, ROUTE_MATCH_LIMIT);
  const hub = matches[0];
  return hub && { hub, slugs: matches.map((stop) => stop.slug), name: hub.name || query, pin: null };
}

function findDirectPriorityEdge(
  originSlugs: readonly string[],
  destinationSlugs: ReadonlySet<string>,
  adjacency: Adjacency,
): GraphEdge | null {
  const isDirectTransit = (leg: RouteLegOption): boolean =>
    leg.legKind === "transit" && destinationSlugs.has(leg.destinationSlug);
  let fallback: GraphEdge | null = null;
  for (const originSlug of originSlugs) {
    for (const edge of adjacency.get(originSlug) ?? []) {
      if (!isDirectTransit(edge.leg)) continue;
      if (edge.source === "community_traced") return edge;
      if (hasCommuterDetails(edge.leg)) fallback ??= edge;
    }
  }
  return fallback;
}

function hasCommuterDetails(leg: RouteLegOption): boolean {
  return leg.fareMax > 0 || leg.calloutLabel.trim().length > 0;
}

function routeCost(edge: GraphEdge, isTransfer: boolean): number {
  const distanceCost = (edge.distanceMeters / METERS_PER_KM) * DISTANCE_COST_PER_KM;
  const priority = edge.source === "community_traced" ? TRACE_COST_FACTOR : 1;
  return (edge.leg.estimatedMinutes + distanceCost) * priority + (isTransfer ? TRANSFER_COST : 0);
}

function runDijkstra(
  originSlugs: readonly string[],
  destinationSlugs: ReadonlySet<string>,
  adjacency: Adjacency,
  costFn: PathCost,
): GraphEdge[] {
  const frontier: QueueNode[] = originSlugs.map((slug) => ({ cost: 0, slug, path: [] }));
  const bestCost = new Map(originSlugs.map((slug) => [slug, 0]));
  const expand = (current: QueueNode): void => {
    for (const edge of adjacency.get(current.slug) ?? []) {
      const isTransfer = current.path.length > 0 && edge.leg.legKind === "transit";
      const nextCost = current.cost + costFn(edge, isTransfer);
      const slug = edge.leg.destinationSlug;
      if (nextCost < (bestCost.get(slug) ?? Number.POSITIVE_INFINITY)) {
        bestCost.set(slug, nextCost);
        frontier.push({ cost: nextCost, slug, path: [...current.path, edge] });
      }
    }
  };
  while (frontier.length > 0) {
    frontier.sort((left, right) => left.cost - right.cost);
    const current = frontier.shift()!;
    if (destinationSlugs.has(current.slug) && current.path.length > 0) return current.path;
    if (current.cost > bestCost.get(current.slug)!) continue;
    expand(current);
  }
  return [];
}

function stitchEdgeCoordinates(edges: readonly GraphEdge[]): (readonly [number, number])[] {
  const stitched: (readonly [number, number])[] = [];
  for (const { leg } of edges) {
    for (const pair of leg.coordinates) {
      const last = stitched.at(-1);
      if (last && last[0] === pair[0] && last[1] === pair[1]) continue;
      stitched.push(pair);
    }
  }
  return stitched;
}

function estimatePinLeg(
  origin: RouteEndpoint,
  destination: RouteEndpoint,
  directRoad: RoadCoordinates | undefined,
  findHubPath: () => GraphEdge[],
): RouteLegOption | null {
  const start = origin.pin ?? origin.hub;
  const end = destination.pin ?? destination.hub;
  const crowMeters = haversineDistanceMeters(
    start.latitude, start.longitude, end.latitude, end.longitude,
  );
  if (crowMeters < MIN_PIN_DISTANCE_METERS) return null;
  const coordinates = directRoad && directRoad.length >= 2
    ? directRoad
    : estimatePinRoad(start, end, crowMeters, findHubPath());
  const endpoints = {
    originName: origin.name,
    destinationName: destination.name,
    originSlug: endpointSlug(origin, "orig"),
    destinationSlug: endpointSlug(destination, "dest"),
    corridorSlug: null,
    calloutLabel: "",
    fareMin: 0,
    fareMax: 0,
    coordinates,
  };
  if (crowMeters <= MAX_PIN_WALK_METERS) {
    return {
      ...endpoints,
      legKind: "walk_transfer",
      vehicleModes: ["walk"],
      estimatedMinutes: Math.max(
        MIN_PIN_WALK_MINUTES,
        Math.round(crowMeters / WALK_METERS_PER_MINUTE),
      ),
      boardingHint: `Walk (${Math.round(crowMeters)} m) to ${destination.name}`,
    };
  }
  return { ...endpoints, ...estimateTransit(origin, coordinates) };
}

function estimatePinRoad(
  start: CustomEndpointPin | StopZoneItem,
  end: CustomEndpointPin | StopZoneItem,
  crowMeters: number,
  hubPath: readonly GraphEdge[],
): RoadCoordinates {
  const first = [start.longitude, start.latitude] as const;
  const last = [end.longitude, end.latitude] as const;
  if (hubPath.length > 0) {
    const viaHubs = [first, ...stitchEdgeCoordinates(hubPath), last];
    if (polylineDistanceMeters(viaHubs) <= crowMeters * MAX_HUB_DETOUR_RATIO) return viaHubs;
  }
  return [first, last];
}

function endpointSlug(endpoint: RouteEndpoint, role: "orig" | "dest"): string {
  if (!endpoint.pin) return endpoint.hub.slug;
  const slug = normalizePlaceText(endpoint.pin.label).replace(/\s+/g, "-").slice(0, PIN_SLUG_LENGTH);
  return `pin-${role}-${slug || (role === "orig" ? "start" : "end")}`;
}

function estimateTransit(
  origin: RouteEndpoint,
  coordinates: RoadCoordinates,
): Pick<RouteLegOption, "legKind" | "vehicleModes" | "estimatedMinutes" | "boardingHint"> {
  const distanceKm = polylineDistanceMeters(coordinates) / METERS_PER_KM;
  return {
    legKind: "transit",
    vehicleModes: estimatedModes(distanceKm),
    estimatedMinutes: estimatedTransitMinutes(distanceKm),
    boardingHint: origin.pin ? `Board along main road at ${origin.name}` : origin.hub.boarding_hint,
  };
}

function estimatedModes(distanceKm: number): string[] {
  if (distanceKm > INTERCITY_TRANSIT_KM) return ["bus", "intercity_sienna"];
  if (distanceKm > LOCAL_TRANSIT_KM) return ["bus", "minibus"];
  return ["bus", "keke", "shared_cab"];
}

function estimatedTransitMinutes(distanceKm: number): number {
  const minutes = distanceKm <= SHORT_TRIP_KM
    ? distanceKm * SHORT_TRIP_MINUTES_PER_KM
    : LONG_TRIP_BASE_MINUTES + distanceKm * LONG_TRIP_MINUTES_PER_KM;
  return Math.max(MIN_TRANSIT_MINUTES, Math.min(MAX_TRANSIT_MINUTES, Math.round(minutes)));
}

function buildItineraryResult(
  strategyLabel: StrategyLabel,
  legs: readonly RouteLegOption[],
): ItineraryResult {
  const transitLegs = legs.filter((leg) => leg.legKind === "transit");
  return {
    strategyLabel,
    totalFareMin: legs.reduce((sum, leg) => sum + leg.fareMin, 0),
    totalFareMax: legs.reduce((sum, leg) => sum + leg.fareMax, 0),
    totalMinutes: legs.reduce((sum, leg) => sum + leg.estimatedMinutes, 0),
    transferCount: Math.max(0, transitLegs.length - 1),
    legs,
    hasUnpricedLegs: transitLegs.some((leg) => leg.fareMax <= 0),
  };
}
