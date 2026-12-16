import { resolveApiUrl } from "./client";

export type LonLatPair = readonly [number, number];

const PUBLIC_OSRM_BASE_URL = "https://router.project-osrm.org";
const PREVIEW_TIMEOUT_MS = 3_800;
const SIMPLIFY_TOLERANCE_DEG = 0.000035; // ~3.8m street-corner fidelity

interface OsrmStepManeuver {
  readonly modifier?: string;
}

interface OsrmRouteEntry {
  readonly distance?: number;
  readonly geometry?: {
    readonly coordinates?: readonly (readonly [number, number])[];
  };
  readonly legs?: readonly {
    readonly steps?: readonly {
      readonly maneuver?: OsrmStepManeuver;
    }[];
  }[];
}

interface OsrmRoutePayload {
  readonly code?: string;
  readonly routes?: readonly OsrmRouteEntry[];
}

/**
 * Snap an ordered chain of `[origin, ...waypoints, destination]` onto real streets and lanes.
 * Tries the local Wayfare `/api/v1/routes/trace-preview` endpoint first, then falls back cleanly
 * to direction-aware OSRM street routing so live previews work on any dev or offline-backend setup.
 */
export async function snapWaypointsToStreets(
  waypoints: readonly LonLatPair[],
  externalSignal?: AbortSignal,
): Promise<{ readonly coordinates: readonly LonLatPair[]; readonly didSnap: boolean }> {
  const deduped = dedupeAdjacentWaypoints(waypoints);
  if (deduped.length < 2) {
    return { coordinates: deduped, didSnap: false };
  }

  const backendSnapped = await tryBackendTracePreview(deduped, externalSignal);
  if (backendSnapped) {
    return { coordinates: backendSnapped, didSnap: true };
  }

  const directOsrmSnapped = await tryDirectOsrmStreetRoute(deduped, externalSignal);
  if (directOsrmSnapped) {
    return { coordinates: directOsrmSnapped, didSnap: true };
  }

  return { coordinates: deduped, didSnap: false };
}

async function tryBackendTracePreview(
  waypoints: readonly LonLatPair[],
  externalSignal?: AbortSignal,
): Promise<readonly LonLatPair[] | null> {
  try {
    const response = await fetchWithAbort(
      resolveApiUrl("/api/v1/routes/trace-preview"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          waypoints: waypoints.map(([lon, lat]) => [lon, lat]),
          snap_to_roads: true,
        }),
      },
      externalSignal,
    );
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as {
      coordinates?: readonly (readonly [number, number])[];
      snapped_to_roads?: boolean;
    };
    if (body.snapped_to_roads && body.coordinates && body.coordinates.length >= 2) {
      return pinEndpoints(body.coordinates, waypoints[0]!, waypoints[waypoints.length - 1]!);
    }
    return null;
  } catch {
    return null;
  }
}

async function tryDirectOsrmStreetRoute(
  waypoints: readonly LonLatPair[],
  externalSignal?: AbortSignal,
): Promise<readonly LonLatPair[] | null> {
  const coordStr = waypoints.map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(";");
  const bearings = computeWaypointAzimuths(waypoints)
    .map((azimuth, index) => `${azimuth},${index === 0 || index === waypoints.length - 1 ? 80 : 105}`)
    .join(";");
  const radiuses = waypoints
    .map((_, index) => (index === 0 || index === waypoints.length - 1 ? "120" : "500"))
    .join(";");

  const directionalUrl =
    `${PUBLIC_OSRM_BASE_URL}/route/v1/driving/${coordStr}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=true&continue_straight=true` +
    `&bearings=${bearings}&radiuses=${radiuses}`;
  const plainUrl =
    `${PUBLIC_OSRM_BASE_URL}/route/v1/driving/${coordStr}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=true&continue_straight=true`;

  const [directionalCandidate, plainCandidate] = await Promise.all([
    fetchBestOsrmCandidate(directionalUrl, externalSignal),
    fetchBestOsrmCandidate(plainUrl, externalSignal),
  ]);

  const candidates = [directionalCandidate, plainCandidate].filter(
    (entry): entry is NonNullable<typeof directionalCandidate> => entry !== null,
  );
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((left, right) => left.score - right.score);
  const winner = candidates[0]!;
  const simplified = simplifyPolyline(winner.coordinates, SIMPLIFY_TOLERANCE_DEG);
  return pinEndpoints(simplified, waypoints[0]!, waypoints[waypoints.length - 1]!);
}

async function fetchBestOsrmCandidate(
  url: string,
  externalSignal?: AbortSignal,
): Promise<{ readonly coordinates: readonly LonLatPair[]; readonly score: number } | null> {
  try {
    const response = await fetchWithAbort(url, undefined, externalSignal);
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as OsrmRoutePayload;
    if (payload.code !== "Ok" || !payload.routes || payload.routes.length === 0) {
      return null;
    }
    let best: { coordinates: readonly LonLatPair[]; score: number } | null = null;
    for (const route of payload.routes) {
      const coords = route.geometry?.coordinates;
      if (!coords || coords.length < 2) {
        continue;
      }
      const uturns = countRouteUturns(route);
      const score = (route.distance ?? 0) + uturns * 2_500;
      if (!best || score < best.score) {
        best = { coordinates: coords, score };
      }
    }
    return best;
  } catch {
    return null;
  }
}

function countRouteUturns(route: OsrmRouteEntry): number {
  let total = 0;
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      if (step.maneuver?.modifier?.includes("uturn")) {
        total += 1;
      }
    }
  }
  return total;
}

function computeWaypointAzimuths(waypoints: readonly LonLatPair[]): number[] {
  return waypoints.map((_, index) => {
    const prev = waypoints[Math.max(0, index - 1)]!;
    const next = waypoints[Math.min(waypoints.length - 1, index + 1)]!;
    return azimuthDegrees(prev, next);
  });
}

function azimuthDegrees(origin: LonLatPair, target: LonLatPair): number {
  const lon1 = (origin[0] * Math.PI) / 180;
  const lat1 = (origin[1] * Math.PI) / 180;
  const lon2 = (target[0] * Math.PI) / 180;
  const lat2 = (target[1] * Math.PI) / 180;
  const deltaLon = lon2 - lon1;
  const sinTerm = Math.sin(deltaLon) * Math.cos(lat2);
  const cosTerm =
    Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLon);
  return Math.round(((Math.atan2(sinTerm, cosTerm) * 180) / Math.PI + 360) % 360) % 360;
}

function dedupeAdjacentWaypoints(points: readonly LonLatPair[]): LonLatPair[] {
  const cleaned: LonLatPair[] = [];
  for (const [lon, lat] of points) {
    const rounded: LonLatPair = [Number(lon.toFixed(6)), Number(lat.toFixed(6))];
    const prev = cleaned[cleaned.length - 1];
    if (!prev || prev[0] !== rounded[0] || prev[1] !== rounded[1]) {
      cleaned.push(rounded);
    }
  }
  return cleaned;
}

function pinEndpoints(
  coordinates: readonly LonLatPair[],
  startPoint: LonLatPair,
  endPoint: LonLatPair,
): LonLatPair[] {
  const copy: LonLatPair[] = coordinates.map(([lon, lat]) => [
    Number(lon.toFixed(6)),
    Number(lat.toFixed(6)),
  ]);
  if (copy.length >= 2) {
    copy[0] = [Number(startPoint[0].toFixed(6)), Number(startPoint[1].toFixed(6))];
    copy[copy.length - 1] = [Number(endPoint[0].toFixed(6)), Number(endPoint[1].toFixed(6))];
  }
  return copy;
}

function simplifyPolyline(points: readonly LonLatPair[], tolerance: number): LonLatPair[] {
  if (points.length <= 3) {
    return [...points];
  }
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [firstIdx, lastIdx] = stack.pop()!;
    let maxDist = 0;
    let splitIdx = -1;
    const startPt = points[firstIdx]!;
    const endPt = points[lastIdx]!;
    for (let idx = firstIdx + 1; idx < lastIdx; idx += 1) {
      const dist = perpendicularDistance(points[idx]!, startPt, endPt);
      if (dist > maxDist) {
        maxDist = dist;
        splitIdx = idx;
      }
    }
    if (maxDist > tolerance && splitIdx !== -1) {
      keep[splitIdx] = 1;
      stack.push([firstIdx, splitIdx], [splitIdx, lastIdx]);
    }
  }
  return points.filter((_, idx) => keep[idx] === 1);
}

function perpendicularDistance(point: LonLatPair, lineStart: LonLatPair, lineEnd: LonLatPair): number {
  const dx = lineEnd[0] - lineStart[0];
  const dy = lineEnd[1] - lineStart[1];
  if (dx === 0 && dy === 0) {
    return Math.hypot(point[0] - lineStart[0], point[1] - lineStart[1]);
  }
  const t = Math.max(
    0,
    Math.min(1, ((point[0] - lineStart[0]) * dx + (point[1] - lineStart[1]) * dy) / (dx * dx + dy * dy)),
  );
  return Math.hypot(point[0] - (lineStart[0] + t * dx), point[1] - (lineStart[1] + t * dy));
}

async function fetchWithAbort(
  url: string,
  init: RequestInit | undefined,
  externalSignal?: AbortSignal,
): Promise<Response> {
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = globalThis.setTimeout(() => controller.abort(), PREVIEW_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
