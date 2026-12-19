import type { RouteLegOption } from "../types";

type Path = RouteLegOption["coordinates"];
type Point = Path[number];

export const MAX_TRACE_POINTS = 60;
export const MAX_SNAPPED_WAYPOINTS = MAX_TRACE_POINTS - 2;
export const MAX_MANUAL_WAYPOINTS = 120;

/** A moved end keeps the original bends. Explicit taps instead describe a replacement line. */
export function tracePath(leg: RouteLegOption, taps: Path, end: Point | null, snap: boolean): Path {
  const start = leg.coordinates[0];
  const destination = end ?? leg.coordinates.at(-1);
  if (!start || !destination || (!end && !taps.length)) return [];
  const interior = taps.length ? taps : retainedBends(leg, snap);
  return distinctTracePoints([start, ...interior, destination]);
}

export function distinctTracePoints(line: Path): Path {
  return line.filter(([lon, lat], index) => {
    const previous = line[index - 1];
    return !previous || lon !== previous[0] || lat !== previous[1];
  });
}

function retainedBends(leg: RouteLegOption, snap: boolean): Path {
  // Display-only road sections and inferred shortcuts do not establish routing constraints.
  if (snap && !leg.roadWaypoints && !leg.corridorSlug) return [];
  const path = snap ? leg.roadWaypoints ?? leg.coordinates : leg.coordinates;
  const limit = snap ? MAX_SNAPPED_WAYPOINTS : MAX_MANUAL_WAYPOINTS;
  if (path.length <= limit + 2) return path.slice(1, -1);

  // Split the span with the largest deviation first, preserving turns and their original order.
  const spans = [largestBend(path, 0, path.length - 1)];
  const bends: number[] = [];
  while (bends.length < limit) {
    const span = spans.reduce((best, next) => next.distance > best.distance ? next : best);
    if (span.distance <= 0) break;
    bends.push(span.pivot);
    spans.splice(spans.indexOf(span), 1,
      largestBend(path, span.start, span.pivot), largestBend(path, span.pivot, span.end));
  }
  return bends.sort((first, second) => first - second).map((index) => path[index]!);
}

function largestBend(path: Path, start: number, end: number) {
  const [startLon, startLat] = path[start]!;
  const [endLon, endLat] = path[end]!;
  const deltaLon = endLon - startLon;
  const deltaLat = endLat - startLat;
  const lengthSquared = deltaLon ** 2 + deltaLat ** 2;
  let distance = 0;
  let pivot = start;
  for (let index = start + 1; index < end; index += 1) {
    const [lon, lat] = path[index]!;
    const projection = (lon - startLon) * deltaLon + (lat - startLat) * deltaLat;
    const fraction = lengthSquared ? Math.min(1, Math.max(0, projection / lengthSquared)) : 0;
    const squared = (lon - startLon - fraction * deltaLon) ** 2 + (lat - startLat - fraction * deltaLat) ** 2;
    if (squared <= distance) continue;
    distance = squared;
    pivot = index;
  }
  return { start, end, pivot, distance };
}
