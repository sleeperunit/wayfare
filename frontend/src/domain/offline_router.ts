import type {
  CompiledCityPack,
  CorridorItem,
  ItineraryResult,
  RouteLegOption,
  StopZoneItem,
} from "../types";

interface InternalGraphEdge {
  readonly legKind: "transit" | "walk_transfer";
  readonly originSlug: string;
  readonly destinationSlug: string;
  readonly corridorSlug: string | null;
  readonly calloutLabel: string;
  readonly vehicleModes: readonly string[];
  readonly fareMin: number;
  readonly fareMax: number;
  readonly estimatedMinutes: number;
  readonly distanceMeters: number;
  readonly boardingHint: string;
  readonly coordinates: readonly (readonly [number, number])[];
  readonly isCommunityTraced: boolean;
}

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

const EARTH_RADIUS_METERS = 6_371_000;
const MAX_WALK_TRANSFER_METERS = 450;
const INTERMEDIATE_STOP_SNAP_METERS = 165;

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
  for (let idx = 1; idx < coordinates.length; idx += 1) {
    const prev = coordinates[idx - 1];
    const curr = coordinates[idx];
    if (prev && curr) {
      total += haversineDistanceMeters(prev[1], prev[0], curr[1], curr[0]);
    }
  }
  return total;
}

function normalizePlaceText(rawText: string): string {
  return rawText.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function scoreSingleStopCandidate(
  candidate: string,
  normalized: string,
  queryTokens: readonly string[],
): number {
  if (!candidate) {
    return 0;
  }
  if (candidate === normalized) {
    return 100;
  }
  const paddedCandidate = ` ${candidate} `;
  const paddedQuery = ` ${normalized} `;
  if (paddedCandidate.startsWith(paddedQuery)) {
    return 90;
  }
  if (paddedCandidate.includes(paddedQuery)) {
    return 78;
  }
  const hasTrailingDigitContinuation =
    /[0-9]$/.test(normalized) && /^[0-9]/.test(candidate.slice(normalized.length));
  if (normalized.length >= 3 && candidate.startsWith(normalized) && !hasTrailingDigitContinuation) {
    return 70;
  }
  if (normalized.length >= 4 && candidate.includes(normalized)) {
    return 52;
  }
  if (
    queryTokens.length >= 2 &&
    queryTokens.every(
      (token) =>
        paddedCandidate.includes(` ${token} `) || (token.length >= 4 && candidate.includes(token)),
    )
  ) {
    return 45;
  }
  return 0;
}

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

interface ScopedCorridor {
  readonly corridor: CorridorItem;
  readonly packStopSlugs: ReadonlySet<string>;
}

function collectStopsAndScopedCorridors(packs: readonly CompiledCityPack[]): {
  readonly stopBySlug: Map<string, StopZoneItem>;
  readonly scopedCorridors: ScopedCorridor[];
} {
  const stopBySlug = new Map<string, StopZoneItem>();
  const scopedCorridors: ScopedCorridor[] = [];
  for (const pack of packs) {
    const packSlugs = new Set<string>();
    for (const stop of pack.stops) {
      packSlugs.add(stop.slug);
      const existing = stopBySlug.get(stop.slug);
      if (!existing) {
        stopBySlug.set(stop.slug, stop);
      } else {
        const mergedAliases = Array.from(new Set([...existing.aliases, ...stop.aliases]));
        stopBySlug.set(stop.slug, { ...existing, aliases: mergedAliases });
      }
    }
    for (const corridor of pack.corridors) {
      scopedCorridors.push({ corridor, packStopSlugs: packSlugs });
    }
  }
  return { stopBySlug, scopedCorridors };
}

export function stitchRoadCoordinatesBetweenStops(
  packs: readonly CompiledCityPack[],
  originSlug: string,
  destinationSlug: string,
): (readonly [number, number])[] {
  if (!originSlug || !destinationSlug || originSlug === destinationSlug) {
    return [];
  }
  const { stopBySlug, scopedCorridors } = collectStopsAndScopedCorridors(packs);
  const adjacency = buildAdjacency(stopBySlug, scopedCorridors);
  const pathEdges = runDijkstra(
    [originSlug],
    new Set([destinationSlug]),
    adjacency,
    (edge, isTransfer) =>
      edge.estimatedMinutes + (edge.distanceMeters / 1000) * 0.5 + (isTransfer ? 4 : 0),
  );
  const stitched: (readonly [number, number])[] = [];
  for (const edge of pathEdges) {
    for (let idx = 0; idx < edge.coordinates.length; idx += 1) {
      const pair = edge.coordinates[idx];
      if (!pair) continue;
      const last = stitched[stitched.length - 1];
      if (last && last[0] === pair[0] && last[1] === pair[1]) {
        continue;
      }
      stitched.push(pair);
    }
  }
  return stitched;
}

export function findOfflineItineraries(
  packs: readonly CompiledCityPack[],
  originQuery: string,
  destinationQuery: string,
  customEndpoints?: CustomEndpointsInput,
): ItineraryResult[] {
  const { stopBySlug, scopedCorridors } = collectStopsAndScopedCorridors(packs);
  const uniqueStops = Array.from(stopBySlug.values());
  const exactOriginStop = uniqueStops.find(
    (stop) => normalizePlaceText(stop.name) === normalizePlaceText(originQuery),
  );
  const exactDestStop = uniqueStops.find(
    (stop) => normalizePlaceText(stop.name) === normalizePlaceText(destinationQuery),
  );
  const originPin =
    !exactOriginStop &&
    customEndpoints?.originPin &&
    normalizePlaceText(customEndpoints.originPin.label) === normalizePlaceText(originQuery)
      ? customEndpoints.originPin
      : null;
  const destPin =
    !exactDestStop &&
    customEndpoints?.destinationPin &&
    normalizePlaceText(customEndpoints.destinationPin.label) ===
      normalizePlaceText(destinationQuery)
      ? customEndpoints.destinationPin
      : null;

  const origins = originPin
    ? [stopBySlug.get(originPin.nearestStopSlug)].filter(
        (item): item is StopZoneItem => Boolean(item),
      )
    : resolveStopMatches(uniqueStops, originQuery, 3);
  const destinations = destPin
    ? [stopBySlug.get(destPin.nearestStopSlug)].filter(
        (item): item is StopZoneItem => Boolean(item),
      )
    : resolveStopMatches(uniqueStops, destinationQuery, 3);
  if (origins.length === 0 || destinations.length === 0) {
    return [];
  }
  const destinationSlugs = new Set(destinations.map((stop) => stop.slug));
  if (origins[0] && destinationSlugs.has(origins[0].slug)) {
    if (originPin || destPin) {
      const localDirect = buildCustomDirectItinerary(
        origins[0],
        destinations[0] ?? origins[0],
        originPin,
        destPin,
        originQuery,
        destinationQuery,
        customEndpoints?.directRoadCoordinates,
      );
      return localDirect ? [localDirect] : [];
    }
    return [];
  }
  const adjacency = buildAdjacency(stopBySlug, scopedCorridors);
  const strategies: {
    label: string;
    costFn: (edge: InternalGraphEdge, isTransfer: boolean) => number;
  }[] = [
    {
      label: "Fastest",
      costFn: (edge, isTransfer) =>
        (edge.estimatedMinutes + (edge.distanceMeters / 1000) * 0.45) *
          (edge.isCommunityTraced ? 0.55 : 1) +
        (isTransfer ? 5 : 0),
    },
    {
      label: "Cheapest",
      costFn: (edge, isTransfer) =>
        (edge.fareMax > 0 || edge.legKind !== "transit"
          ? (edge.fareMin + edge.fareMax) * 0.5
          : 150 + (edge.distanceMeters / 1000) * 35) +
        edge.estimatedMinutes * (edge.isCommunityTraced ? 0.7 : 1.2) +
        (edge.distanceMeters / 1000) * (edge.isCommunityTraced ? 0.2 : 0.4) +
        (isTransfer ? 35 : 0),
    },
    {
      label: "Fewest Changes",
      costFn: (edge, isTransfer) =>
        (isTransfer ? 45 : 0) +
        (edge.estimatedMinutes + (edge.distanceMeters / 1000) * 0.8) *
          (edge.isCommunityTraced ? 0.55 : 1),
    },
  ];

  const candidatePaths: { label: string; edges: InternalGraphEdge[] }[] = [];
  const seenSignatures = new Set<string>();
  const originSlugs = origins.map((stop) => stop.slug);

  // Prioritize a direct community-traced or commuter-priced corridor matching origin -> destination first.
  const directPriorityEdge = findDirectPriorityEdge(originSlugs, destinationSlugs, adjacency);
  if (directPriorityEdge) {
    const sig = `${directPriorityEdge.originSlug}->${directPriorityEdge.destinationSlug}`;
    seenSignatures.add(sig);
    candidatePaths.push({ label: "Direct", edges: [directPriorityEdge] });
  }

  for (const strategy of strategies) {
    const pathEdges = runDijkstra(originSlugs, destinationSlugs, adjacency, strategy.costFn);
    if (pathEdges.length === 0) {
      continue;
    }
    const signature = pathEdges
      .map((edge) => `${edge.originSlug}->${edge.destinationSlug}`)
      .join("|");
    if (seenSignatures.has(signature)) {
      continue;
    }
    seenSignatures.add(signature);
    candidatePaths.push({ label: strategy.label, edges: pathEdges });
  }

  if (originPin || destPin) {
    const primaryHubEdges = candidatePaths[0]?.edges ?? [];
    const customDirect = buildCustomDirectItinerary(
      origins[0]!,
      destinations[0]!,
      originPin,
      destPin,
      originQuery,
      destinationQuery,
      customEndpoints?.directRoadCoordinates,
      primaryHubEdges,
    );
    return customDirect ? [customDirect] : [];
  }

  if (candidatePaths.length === 0) {
    return [];
  }

  const primaryCandidate = candidatePaths[0]!;
  return [collapseEdgesToDirectItinerary(primaryCandidate.edges, stopBySlug)];
}

function findDirectPriorityEdge(
  originSlugs: readonly string[],
  destinationSlugs: Set<string>,
  adjacency: Map<string, InternalGraphEdge[]>,
): InternalGraphEdge | null {
  let fallbackPriced: InternalGraphEdge | null = null;
  for (const origSlug of originSlugs) {
    for (const edge of adjacency.get(origSlug) ?? []) {
      if (edge.legKind !== "transit" || !destinationSlugs.has(edge.destinationSlug)) {
        continue;
      }
      if (edge.isCommunityTraced) {
        return edge;
      }
      if (!fallbackPriced && (edge.fareMax > 0 || edge.calloutLabel.trim().length > 0)) {
        fallbackPriced = edge;
      }
    }
  }
  return fallbackPriced;
}

function stitchEdgeCoordinates(
  edges: readonly InternalGraphEdge[],
): (readonly [number, number])[] {
  const stitched: (readonly [number, number])[] = [];
  for (const edge of edges) {
    for (const pair of edge.coordinates) {
      const last = stitched[stitched.length - 1];
      if (last && last[0] === pair[0] && last[1] === pair[1]) {
        continue;
      }
      stitched.push(pair);
    }
  }
  return stitched;
}

function collapseEdgesToDirectItinerary(
  edges: readonly InternalGraphEdge[],
  stopBySlug: Map<string, StopZoneItem>,
): ItineraryResult {
  if (edges.length === 1) {
    return buildItineraryResult("Direct", edges, stopBySlug);
  }
  const firstEdge = edges[0]!;
  const lastEdge = edges[edges.length - 1]!;
  const originStop = stopBySlug.get(firstEdge.originSlug);
  const destStop = stopBySlug.get(lastEdge.destinationSlug);
  const transitEdges = edges.filter((edge) => edge.legKind === "transit");
  const allPriced = transitEdges.length > 0 && transitEdges.every((edge) => edge.fareMax > 0);
  const totalFareMin = allPriced ? transitEdges.reduce((sum, edge) => sum + edge.fareMin, 0) : 0;
  const totalFareMax = allPriced ? transitEdges.reduce((sum, edge) => sum + edge.fareMax, 0) : 0;
  const totalMinutes = edges.reduce((sum, edge) => sum + edge.estimatedMinutes, 0);
  const mergedModes = Array.from(
    new Set(transitEdges.flatMap((edge) => edge.vehicleModes)),
  ).slice(0, 3);
  const stitchedCoords = stitchEdgeCoordinates(edges);

  const directLeg: RouteLegOption = {
    legKind: "transit",
    originName: originStop?.name ?? firstEdge.originSlug,
    destinationName: destStop?.name ?? lastEdge.destinationSlug,
    originSlug: firstEdge.originSlug,
    destinationSlug: lastEdge.destinationSlug,
    corridorSlug: null,
    calloutLabel: "",
    vehicleModes: mergedModes.length > 0 ? mergedModes : ["bus"],
    fareMin: totalFareMin,
    fareMax: totalFareMax,
    estimatedMinutes: totalMinutes,
    boardingHint: originStop?.boarding_hint ?? firstEdge.boardingHint,
    coordinates: stitchedCoords,
  };

  return {
    strategyLabel: "Direct",
    totalFareMin,
    totalFareMax,
    totalMinutes,
    transferCount: 0,
    legs: [directLeg],
    hasUnpricedLegs: !allPriced,
  };
}

function buildCustomDirectItinerary(
  originHub: StopZoneItem,
  destHub: StopZoneItem,
  originPin: CustomEndpointPin | null,
  destPin: CustomEndpointPin | null,
  originQuery: string,
  destinationQuery: string,
  directRoadCoordinates?: readonly (readonly [number, number])[],
  hubEdges?: readonly InternalGraphEdge[],
): ItineraryResult | null {
  const startLat = originPin?.latitude ?? originHub.latitude;
  const startLon = originPin?.longitude ?? originHub.longitude;
  const endLat = destPin?.latitude ?? destHub.latitude;
  const endLon = destPin?.longitude ?? destHub.longitude;
  const crowMeters = haversineDistanceMeters(startLat, startLon, endLat, endLon);
  if (crowMeters < 60) {
    return null;
  }
  const startName = originPin?.label ?? (originHub.name || originQuery);
  const endName = destPin?.label ?? (destHub.name || destinationQuery);
  const startSlug = originPin
    ? `pin-orig-${normalizePlaceText(originPin.label).replace(/\s+/g, "-").slice(0, 36) || "start"}`
    : originHub.slug;
  const endSlug = destPin
    ? `pin-dest-${normalizePlaceText(destPin.label).replace(/\s+/g, "-").slice(0, 36) || "end"}`
    : destHub.slug;

  let coordinates: readonly (readonly [number, number])[] = [
    [startLon, startLat],
    [endLon, endLat],
  ];
  if (directRoadCoordinates && directRoadCoordinates.length >= 2) {
    coordinates = directRoadCoordinates;
  } else if (hubEdges && hubEdges.length > 0) {
    const viaHubCoords: (readonly [number, number])[] = [
      [startLon, startLat],
      ...stitchEdgeCoordinates(hubEdges),
      [endLon, endLat],
    ];
    if (polylineDistanceMeters(viaHubCoords) <= crowMeters * 1.45) {
      coordinates = viaHubCoords;
    }
  }

  if (crowMeters <= 700) {
    const walkMins = Math.max(2, Math.round(crowMeters / 75));
    const walkLeg: RouteLegOption = {
      legKind: "walk_transfer",
      originName: startName,
      destinationName: endName,
      originSlug: startSlug,
      destinationSlug: endSlug,
      corridorSlug: null,
      calloutLabel: "",
      vehicleModes: ["walk"],
      fareMin: 0,
      fareMax: 0,
      estimatedMinutes: walkMins,
      boardingHint: `Walk (${Math.round(crowMeters)} m) to ${endName}`,
      coordinates,
    };
    return {
      strategyLabel: "Direct",
      totalFareMin: 0,
      totalFareMax: 0,
      totalMinutes: walkMins,
      transferCount: 0,
      legs: [walkLeg],
      hasUnpricedLegs: false,
    };
  }

  const distKm = Math.max(0.5, polylineDistanceMeters(coordinates) / 1000);
  const estMinutes = Math.max(
    5,
    Math.min(960, Math.round(distKm <= 18 ? distKm * 2.2 : 12 + distKm * 1.05)),
  );
  const vehicleModes =
    distKm > 35
      ? ["bus", "intercity_sienna"]
      : distKm > 8
        ? ["bus", "minibus"]
        : ["bus", "keke", "shared_cab"];
  const boardingHint = originPin
    ? `Board along main road at ${startName}`
    : originHub.boarding_hint;
  const transitLeg: RouteLegOption = {
    legKind: "transit",
    originName: startName,
    destinationName: endName,
    originSlug: startSlug,
    destinationSlug: endSlug,
    corridorSlug: null,
    calloutLabel: "",
    vehicleModes,
    fareMin: 0,
    fareMax: 0,
    estimatedMinutes: estMinutes,
    boardingHint,
    coordinates,
  };
  return {
    strategyLabel: "Direct",
    totalFareMin: 0,
    totalFareMax: 0,
    totalMinutes: estMinutes,
    transferCount: 0,
    legs: [transitLeg],
    hasUnpricedLegs: true,
  };
}

function roundFareTo50(rawFare: number): number {
  if (rawFare <= 0) {
    return 0;
  }
  return Math.max(50, Math.round(rawFare / 50) * 50);
}

function cumulativePolylineMeters(
  coordinates: readonly (readonly [number, number])[],
): number[] {
  const totals = [0];
  for (let idx = 1; idx < coordinates.length; idx += 1) {
    const prev = coordinates[idx - 1];
    const curr = coordinates[idx];
    const step = prev && curr ? haversineDistanceMeters(prev[1], prev[0], curr[1], curr[0]) : 0;
    totals.push((totals[totals.length - 1] ?? 0) + step);
  }
  return totals;
}

function orderedStopsAlongCorridor(
  corridor: CorridorItem,
  stopBySlug: Map<string, StopZoneItem>,
  packStopSlugs: ReadonlySet<string>,
): { readonly slug: string; readonly vertexIdx: number }[] {
  const originEntry = { slug: corridor.origin_slug, vertexIdx: 0 };
  const lastVertexIdx = Math.max(1, corridor.coordinates.length - 1);
  const destEntry = { slug: corridor.destination_slug, vertexIdx: lastVertexIdx };
  if (corridor.coordinates.length < 3) {
    return [originEntry, destEntry];
  }
  const midpoints: { slug: string; vertexIdx: number }[] = [];
  for (const stop of stopBySlug.values()) {
    if (
      stop.slug === corridor.origin_slug ||
      stop.slug === corridor.destination_slug ||
      !packStopSlugs.has(stop.slug)
    ) {
      continue;
    }
    let bestIdx = -1;
    let bestDist = INTERMEDIATE_STOP_SNAP_METERS;
    for (let vIdx = 1; vIdx < corridor.coordinates.length - 1; vIdx += 1) {
      const pair = corridor.coordinates[vIdx];
      if (!pair) continue;
      const dist = haversineDistanceMeters(stop.latitude, stop.longitude, pair[1], pair[0]);
      if (dist <= bestDist) {
        bestDist = dist;
        bestIdx = vIdx;
      }
    }
    if (bestIdx >= 1) {
      midpoints.push({ slug: stop.slug, vertexIdx: bestIdx });
    }
  }
  midpoints.sort((left, right) => left.vertexIdx - right.vertexIdx);
  const seen = new Set<string>([corridor.origin_slug, corridor.destination_slug]);
  const dedupedMid = midpoints.filter((item) => {
    if (seen.has(item.slug)) return false;
    seen.add(item.slug);
    return true;
  });
  return [originEntry, ...dedupedMid, destEntry];
}

function buildAdjacency(
  stopBySlug: Map<string, StopZoneItem>,
  scopedCorridors: readonly ScopedCorridor[],
): Map<string, InternalGraphEdge[]> {
  const adjacency = new Map<string, InternalGraphEdge[]>();
  const directedPairs = new Set<string>();
  for (const slug of stopBySlug.keys()) {
    adjacency.set(slug, []);
  }

  for (const { corridor, packStopSlugs } of scopedCorridors) {
    if (!stopBySlug.has(corridor.origin_slug) || !stopBySlug.has(corridor.destination_slug)) {
      continue;
    }
    const chain = orderedStopsAlongCorridor(corridor, stopBySlug, packStopSlugs);
    const cumMeters = cumulativePolylineMeters(corridor.coordinates);
    const totalMeters = cumMeters[cumMeters.length - 1] ?? 0;
    const totalSteps = Math.max(1, chain.length - 1);
    for (let startIdx = 0; startIdx < chain.length - 1; startIdx += 1) {
      for (let endIdx = startIdx + 1; endIdx < chain.length; endIdx += 1) {
        const startItem = chain[startIdx]!;
        const endItem = chain[endIdx]!;
        const pairKey = `${startItem.slug}->${endItem.slug}`;
        const isFullSpan = startIdx === 0 && endIdx === totalSteps;
        if (!isFullSpan && directedPairs.has(pairKey)) {
          continue;
        }
        const fraction =
          totalMeters > 10 &&
          startItem.vertexIdx >= 0 &&
          endItem.vertexIdx > startItem.vertexIdx &&
          endItem.vertexIdx < cumMeters.length
            ? Math.max(
                0.08,
                Math.min(
                  1,
                  ((cumMeters[endItem.vertexIdx] ?? 0) - (cumMeters[startItem.vertexIdx] ?? 0)) /
                    totalMeters,
                ),
              )
            : (endIdx - startIdx) / totalSteps;
        const fareMin = isFullSpan
          ? corridor.off_peak_fare_min
          : roundFareTo50(corridor.off_peak_fare_min * fraction);
        const fareMax = isFullSpan
          ? corridor.peak_fare_max
          : Math.max(fareMin, roundFareTo50(corridor.peak_fare_max * fraction));
        const minutes = isFullSpan
          ? corridor.estimated_minutes
          : Math.max(4, Math.round(corridor.estimated_minutes * fraction));
        const subCoords =
          corridor.coordinates.length >= 2
            ? corridor.coordinates.slice(startItem.vertexIdx, endItem.vertexIdx + 1)
            : corridor.coordinates;
        const originStop = stopBySlug.get(startItem.slug)!;
        const destStop = stopBySlug.get(endItem.slug)!;
        const coordsToUse =
          subCoords.length >= 2
            ? subCoords
            : ([
                [originStop.longitude, originStop.latitude],
                [destStop.longitude, destStop.latitude],
              ] as const);

        const segMeters =
          coordsToUse.length >= 2
            ? polylineDistanceMeters(coordsToUse)
            : haversineDistanceMeters(
                originStop.latitude,
                originStop.longitude,
                destStop.latitude,
                destStop.longitude,
              );
        const isCommunityTraced =
          isFullSpan && corridor.verification_status === "community_traced";
        const candidateEdge: InternalGraphEdge = {
          legKind: "transit",
          originSlug: startItem.slug,
          destinationSlug: endItem.slug,
          corridorSlug: corridor.slug,
          calloutLabel: corridor.callout_label,
          vehicleModes: corridor.vehicle_modes,
          fareMin,
          fareMax,
          estimatedMinutes: minutes,
          distanceMeters: segMeters,
          boardingHint: originStop.boarding_hint,
          coordinates: coordsToUse,
          isCommunityTraced,
        };
        const bucket = adjacency.get(startItem.slug);
        if (bucket) {
          const existingIdx = bucket.findIndex(
            (item) => item.legKind === "transit" && item.destinationSlug === endItem.slug,
          );
          if (existingIdx >= 0) {
            const existingEdge = bucket[existingIdx]!;
            if (!existingEdge.isCommunityTraced || candidateEdge.isCommunityTraced) {
              const isIntercitySub =
                !isFullSpan && corridor.vehicle_modes.includes("intercity_sienna");
              const shouldReplace =
                candidateEdge.isCommunityTraced ||
                (!isIntercitySub &&
                  (isFullSpan || segMeters < existingEdge.distanceMeters * 0.92));
              if (shouldReplace) {
                bucket[existingIdx] = candidateEdge;
              }
            }
          } else {
            bucket.push(candidateEdge);
          }
        }
        directedPairs.add(pairKey);
      }
    }
  }

  // Ensure every informal transit segment has a return direction
  const reverseEdges: InternalGraphEdge[] = [];
  for (const edges of adjacency.values()) {
    for (const edge of edges) {
      const revKey = `${edge.destinationSlug}->${edge.originSlug}`;
      if (edge.legKind === "transit" && !directedPairs.has(revKey)) {
        directedPairs.add(revKey);
        const revOrigin = stopBySlug.get(edge.destinationSlug);
        const revDest = stopBySlug.get(edge.originSlug);
        if (revOrigin && revDest) {
          reverseEdges.push({
            legKind: "transit",
            originSlug: edge.destinationSlug,
            destinationSlug: edge.originSlug,
            corridorSlug: edge.corridorSlug,
            calloutLabel: "",
            vehicleModes: edge.vehicleModes,
            fareMin: edge.fareMin,
            fareMax: edge.fareMax,
            estimatedMinutes: edge.estimatedMinutes,
            distanceMeters: edge.distanceMeters,
            boardingHint: revOrigin.boarding_hint,
            coordinates: [...edge.coordinates].reverse(),
            isCommunityTraced: false,
          });
        }
      }
    }
  }
  for (const revEdge of reverseEdges) {
    adjacency.get(revEdge.originSlug)?.push(revEdge);
  }

  const stopList = Array.from(stopBySlug.values());
  for (let firstIndex = 0; firstIndex < stopList.length; firstIndex += 1) {
    const originStop = stopList[firstIndex];
    if (!originStop) continue;
    for (let secondIndex = firstIndex + 1; secondIndex < stopList.length; secondIndex += 1) {
      const targetStop = stopList[secondIndex];
      if (!targetStop) continue;
      const meters = haversineDistanceMeters(
        originStop.latitude,
        originStop.longitude,
        targetStop.latitude,
        targetStop.longitude,
      );
      if (meters >= 1 && meters <= MAX_WALK_TRANSFER_METERS) {
        const walkMinutes = Math.max(1, Math.round(meters / 75));
        adjacency
          .get(originStop.slug)
          ?.push(makeWalkEdge(originStop, targetStop, walkMinutes, meters));
        adjacency
          .get(targetStop.slug)
          ?.push(makeWalkEdge(targetStop, originStop, walkMinutes, meters));
      }
    }
  }
  return adjacency;
}

function makeWalkEdge(
  originStop: StopZoneItem,
  targetStop: StopZoneItem,
  walkMinutes: number,
  distanceMeters: number,
): InternalGraphEdge {
  return {
    legKind: "walk_transfer",
    originSlug: originStop.slug,
    destinationSlug: targetStop.slug,
    corridorSlug: null,
    calloutLabel: "",
    vehicleModes: ["walk"],
    fareMin: 0,
    fareMax: 0,
    estimatedMinutes: walkMinutes,
    distanceMeters,
    boardingHint: `Walk ~${walkMinutes} min to ${targetStop.name}`,
    coordinates: [
      [originStop.longitude, originStop.latitude],
      [targetStop.longitude, targetStop.latitude],
    ],
    isCommunityTraced: false,
  };
}

function runDijkstra(
  originSlugs: readonly string[],
  destinationSlugs: Set<string>,
  adjacency: Map<string, InternalGraphEdge[]>,
  costFn: (edge: InternalGraphEdge, isTransfer: boolean) => number,
): InternalGraphEdge[] {
  interface QueueNode {
    readonly cost: number;
    readonly slug: string;
    readonly path: InternalGraphEdge[];
  }
  const frontier: QueueNode[] = [];
  const bestCost = new Map<string, number>();
  for (const slug of originSlugs) {
    bestCost.set(slug, 0);
    frontier.push({ cost: 0, slug, path: [] });
  }
  while (frontier.length > 0) {
    frontier.sort((left, right) => left.cost - right.cost);
    const current = frontier.shift();
    if (!current) {
      break;
    }
    if (destinationSlugs.has(current.slug) && current.path.length > 0) {
      return current.path;
    }
    if (current.cost > (bestCost.get(current.slug) ?? Number.POSITIVE_INFINITY)) {
      continue;
    }
    for (const edge of adjacency.get(current.slug) ?? []) {
      const isTransfer = current.path.length > 0 && edge.legKind === "transit";
      const nextCost = current.cost + costFn(edge, isTransfer);
      if (nextCost < (bestCost.get(edge.destinationSlug) ?? Number.POSITIVE_INFINITY)) {
        bestCost.set(edge.destinationSlug, nextCost);
        frontier.push({ cost: nextCost, slug: edge.destinationSlug, path: [...current.path, edge] });
      }
    }
  }
  return [];
}

function buildItineraryResult(
  strategyLabel: string,
  edges: readonly InternalGraphEdge[],
  stopBySlug: Map<string, StopZoneItem>,
): ItineraryResult {
  const legs: RouteLegOption[] = edges.map((edge) => ({
    legKind: edge.legKind,
    originName: stopBySlug.get(edge.originSlug)?.name ?? edge.originSlug,
    destinationName: stopBySlug.get(edge.destinationSlug)?.name ?? edge.destinationSlug,
    originSlug: edge.originSlug,
    destinationSlug: edge.destinationSlug,
    corridorSlug: edge.corridorSlug,
    calloutLabel: edge.calloutLabel,
    vehicleModes: edge.vehicleModes,
    fareMin: edge.fareMin,
    fareMax: edge.fareMax,
    estimatedMinutes: edge.estimatedMinutes,
    boardingHint: edge.boardingHint,
    coordinates: edge.coordinates,
  }));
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
