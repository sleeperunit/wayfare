import { haversineDistanceMeters } from "../domain/offline_graph";
import { resolveApiUrl } from "./client";

export type LonLatPair = readonly [number, number];
type Path = readonly LonLatPair[];

const PREVIEW_TIMEOUT_MS = 7_500;
const MAX_OFFSET_METERS = 25;
const MAX_CACHE_ENTRIES = 24;
const MAX_WAYPOINTS = 60;
const CACHE_TTL_MS = 15 * 60_000;
const previews = new Map<string, { coordinates: Path; expires: number }>();

/** Keep directed geometry in memory only. Never treat a failed preview as a road. */
export async function snapWaypointsToStreets(
  waypoints: Path, externalSignal?: AbortSignal,
): Promise<{ readonly coordinates: Path; readonly didSnap: boolean }> {
  const points = waypoints.filter(([lon, lat], index) => {
    const previous = waypoints[index - 1];
    return !previous || previous[0] !== lon || previous[1] !== lat;
  });
  const fallback = { coordinates: points, didSnap: false };
  if (externalSignal?.aborted || points.length < 2 || points.length > MAX_WAYPOINTS) return fallback;
  const key = JSON.stringify(points);
  const cached = previews.get(key);
  if (cached && cached.expires > Date.now()) return { coordinates: cached.coordinates, didSnap: true };

  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  externalSignal?.addEventListener("abort", cancel, { once: true });
  const timer = globalThis.setTimeout(cancel, PREVIEW_TIMEOUT_MS);
  try {
    const coordinates = await requestPreview(points, controller.signal);
    if (controller.signal.aborted || !isDirectedRoad(coordinates, points)) return fallback;
    const anchored = [points[0]!, ...coordinates.slice(1, -1), points.at(-1)!];
    if (previews.size >= MAX_CACHE_ENTRIES) previews.delete(previews.keys().next().value!);
    previews.set(key, { coordinates: anchored, expires: Date.now() + CACHE_TTL_MS });
    return { coordinates: anchored, didSnap: true };
  } catch {
    return fallback;
  } finally {
    globalThis.clearTimeout(timer);
    externalSignal?.removeEventListener("abort", cancel);
  }
}

async function requestPreview(points: Path, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(resolveApiUrl("/api/v1/routes/trace-preview"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ waypoints: points, snap_to_roads: true }), signal,
  });
  // Only a missing API triggers the legacy static-site fallback, never a provider refusal or timeout.
  if (response.status === 404 && !signal.aborted) return requestStaticPreview(points, signal);
  if (!response.ok) return null;
  const preview = await response.json() as { snapped_to_roads?: boolean; coordinates?: unknown };
  return preview.snapped_to_roads === true ? preview.coordinates : null;
}

async function requestStaticPreview(points: Path, signal: AbortSignal): Promise<unknown> {
  const base = import.meta.env.VITE_OSRM_BASE_URL?.trim() || "https://router.project-osrm.org";
  const path = points.map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(";");
  const radiuses = points.map(() => MAX_OFFSET_METERS).join(";");
  const url = `${base.replace(/\/+$/, "")}/route/v1/driving/${path}?overview=full&geometries=geojson&radiuses=${radiuses}`;
  const response = await fetch(url, { signal });
  if (!response.ok) return null;
  const payload = await response.json() as { code?: string; routes?: { geometry?: { coordinates?: unknown } }[] };
  return payload.code === "Ok" ? payload.routes?.[0]?.geometry?.coordinates : null;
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
