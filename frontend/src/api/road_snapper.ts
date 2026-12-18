import { haversineDistanceMeters } from "../domain/offline_graph";
import { resolveApiUrl } from "./client";

export type LonLatPair = readonly [number, number];
type Path = readonly LonLatPair[];

interface RoadMiss {
  readonly failureReason: "no_segment" | "no_route";
  readonly unmatchedWaypoint?: number;
}
export interface RoadPreview extends Partial<RoadMiss> {
  readonly coordinates: Path;
  readonly didSnap: boolean;
}
type PreviewResult = { readonly coordinates: Path } | RoadMiss;
interface PendingPreview {
  readonly controller: AbortController;
  readonly result: Promise<PreviewResult | null>;
  consumers: number;
  cancelTimer?: ReturnType<typeof setTimeout>;
}

const PREVIEW_TIMEOUT_MS = 7_500;
const CANCEL_GRACE_MS = 300;
export const MAX_OFFSET_METERS = 25;
const MAX_CACHE_ENTRIES = 24;
const MAX_WAYPOINTS = 60;
const CACHE_TTL_MS = 15 * 60_000;
const MISS_TTL_MS = 30_000;
const previews = new Map<string, { result: PreviewResult; expires: number }>();
const pending = new Map<string, PendingPreview>();

/** Keep directed geometry in memory only. Never treat a failed preview as a road. */
export async function snapWaypointsToStreets(
  waypoints: Path, externalSignal?: AbortSignal,
): Promise<RoadPreview> {
  const points = waypoints.filter(([lon, lat], index) => {
    const previous = waypoints[index - 1];
    return !previous || previous[0] !== lon || previous[1] !== lat;
  });
  const fallback = { coordinates: points, didSnap: false };
  if (externalSignal?.aborted || points.length < 2 || points.length > MAX_WAYPOINTS) return fallback;
  const key = waypointPath(points);
  const cached = previews.get(key);
  const result = cached && cached.expires > Date.now()
    ? cached.result : await sharePreview(key, points, externalSignal);
  if (!result || externalSignal?.aborted) return fallback;
  if ("failureReason" in result) return { ...fallback, ...result };
  // The provider rounds to six decimals. Check the actual caller's pins before anchoring.
  if (!isDirectedRoad(result.coordinates, points)) return fallback;
  const anchored = [points[0]!, ...result.coordinates.slice(1, -1), points.at(-1)!];
  return { coordinates: anchored, didSnap: true };
}

function waypointPath(points: Path): string {
  return points.map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(";");
}

function sharePreview(key: string, points: Path, signal?: AbortSignal): Promise<PreviewResult | null> {
  const request = pending.get(key) ?? startPreview(key, points);
  globalThis.clearTimeout(request.cancelTimer);
  request.consumers += 1;
  if (!signal) return request.result;
  return new Promise((resolve) => {
    const cancel = (): void => {
      resolve(null);
      request.consumers -= 1;
      if (request.consumers > 0) return;
      // Pack refreshes replace the search effect before its replacement can subscribe.
      request.cancelTimer = globalThis.setTimeout(() => {
        if (pending.get(key) !== request) return;
        pending.delete(key);
        request.controller.abort();
      }, CANCEL_GRACE_MS);
    };
    signal.addEventListener("abort", cancel, { once: true });
    void request.result.then((result) => {
      signal.removeEventListener("abort", cancel);
      resolve(result);
    });
  });
}

function startPreview(key: string, points: Path): PendingPreview {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), PREVIEW_TIMEOUT_MS);
  const result = requestPreview(points, controller.signal).then((preview) => {
    if (!preview || controller.signal.aborted) return null;
    const ttl = "failureReason" in preview ? MISS_TTL_MS : CACHE_TTL_MS;
    previews.delete(key);
    if (previews.size >= MAX_CACHE_ENTRIES) previews.delete(previews.keys().next().value!);
    previews.set(key, { result: preview, expires: Date.now() + ttl });
    return preview;
  }).catch(() => null).finally(() => {
    globalThis.clearTimeout(timer);
    if (pending.get(key)?.controller === controller) pending.delete(key);
  });
  const request = { controller, result, consumers: 0 };
  pending.set(key, request);
  return request;
}

async function requestPreview(points: Path, signal: AbortSignal): Promise<PreviewResult | null> {
  const response = await fetch(resolveApiUrl("/api/v1/routes/trace-preview"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ waypoints: points, snap_to_roads: true }), signal,
  });
  // Only a missing API triggers the legacy static-site fallback, never a provider refusal or timeout.
  if (response.status === 404 && !signal.aborted) return requestStaticPreview(points, signal);
  if (!response.ok) return null;
  const preview = await response.json() as {
    snapped_to_roads?: boolean; coordinates?: unknown; failure_reason?: unknown; unmatched_waypoint?: unknown;
  };
  if (preview.snapped_to_roads === true) return directedPreview(preview.coordinates, points);
  if (preview.snapped_to_roads !== false) return null;
  return roadMiss(preview.failure_reason, preview.unmatched_waypoint, points.length);
}

async function requestStaticPreview(points: Path, signal: AbortSignal): Promise<PreviewResult | null> {
  const base = import.meta.env.VITE_OSRM_BASE_URL?.trim() || "https://router.project-osrm.org";
  const path = waypointPath(points);
  const radiuses = points.map(() => MAX_OFFSET_METERS).join(";");
  const url = `${base.replace(/\/+$/, "")}/route/v1/driving/${path}?overview=full&geometries=geojson&radiuses=${radiuses}`;
  const response = await fetch(url, { signal });
  if (!response.ok && response.status !== 400) return null;
  const payload = await response.json() as {
    code?: string; message?: string; routes?: { geometry?: { coordinates?: unknown } }[];
  };
  if (payload.code === "NoRoute") return { failureReason: "no_route" };
  if (payload.code === "NoSegment") {
    const match = /^Could not find a matching segment for coordinate ([0-9]{1,3})$/.exec(payload.message ?? "");
    return roadMiss("no_segment", Number(match?.[1]), points.length);
  }
  if (!response.ok || payload.code !== "Ok") return null;
  return directedPreview(payload.routes?.[0]?.geometry?.coordinates, points);
}

function roadMiss(reason: unknown, index: unknown, count: number): RoadMiss | null {
  if (reason === "no_route") return { failureReason: reason };
  if (reason !== "no_segment") return null;
  if (typeof index === "number" && Number.isInteger(index) && index >= 0 && index < count) {
    return { failureReason: reason, unmatchedWaypoint: index };
  }
  return { failureReason: reason };
}

function directedPreview(coordinates: unknown, points: Path): PreviewResult | null {
  return isDirectedRoad(coordinates, points) ? { coordinates } : null;
}

export function isDirectedRoad(coordinates: unknown, waypoints: Path): coordinates is Path {
  if (!Array.isArray(coordinates) || coordinates.length < 2 || waypoints.length < 2) return false;
  if (!coordinates.every(isCoordinate)) return false;
  if (!near(waypoints[0]!, coordinates[0]!) || !near(waypoints.at(-1)!, coordinates.at(-1)!)) return false;
  let next = 1;
  for (let index = 1; index < coordinates.length - 1 && next < waypoints.length - 1; index += 1) {
    if (near(waypoints[next]!, coordinates[index]!)) next += 1;
  }
  return next === waypoints.length - 1;
}

function isCoordinate(point: unknown): point is LonLatPair {
  return Array.isArray(point) && point.length === 2 && point.every(Number.isFinite) &&
    Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90;
}

function near([lon, lat]: LonLatPair, [otherLon, otherLat]: LonLatPair): boolean {
  return haversineDistanceMeters(lat, lon, otherLat, otherLon) <= MAX_OFFSET_METERS;
}
