import type { RouteLegOption } from "../types";
import { haversineDistanceMeters } from "./offline_graph";

type Path = RouteLegOption["coordinates"];
type Point = Path[number];
export const MAX_OFFSET_METERS = 25;
const MAX_GAP_METERS = 250;

interface MapSegment {
  readonly coordinates: Path;
  readonly approximate: boolean;
}

export function accessLimit(pins: Path): number {
  if (pins.length !== 2) return MAX_OFFSET_METERS;
  return Math.max(MAX_OFFSET_METERS, Math.min(MAX_GAP_METERS, Math.floor(distance(pins[0]!, pins[1]!) / 10)));
}

export function accessGaps(pins: Path, section: Path): readonly [number, number] {
  return [distance(pins[0]!, section[0]!), distance(pins.at(-1)!, section.at(-1)!)];
}

/** Draw only the provider's road as solid. An access gap is not a pedestrian route. */
export function mapSegments(leg: RouteLegOption): MapSegment[] {
  const { coordinates, roadSection } = leg;
  if (coordinates.length < 2) return [];
  if (!roadSection) {
    const approximate = !leg.hasRoadPreview && (Boolean(leg.roadWaypoints) || !leg.corridorSlug);
    if (approximate && leg.legKind === "transit" && coordinates.length === 2) return [];
    return [{ coordinates, approximate }];
  }
  const [startGap, endGap] = accessGaps(coordinates, roadSection);
  const segments = [{ coordinates: roadSection, approximate: false }];
  if (startGap > MAX_OFFSET_METERS) {
    segments.unshift({ coordinates: [coordinates[0]!, roadSection[0]!], approximate: true });
  }
  if (endGap > MAX_OFFSET_METERS) {
    segments.push({ coordinates: [roadSection.at(-1)!, coordinates.at(-1)!], approximate: true });
  }
  return segments;
}

function distance([lon, lat]: Point, [otherLon, otherLat]: Point): number {
  return haversineDistanceMeters(lat, lon, otherLat, otherLon);
}
