import { NIGERIA_STATES } from "../packs/nigeria_states";
import { haversineDistanceMeters } from "./offline_graph";
import { normalizePlaceText } from "./place_matching";

export interface DirectoryPlace {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly kind: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly state: string;
  readonly locality: string;
  readonly address: string;
  readonly source: string;
  readonly attribution: string;
}

type PlacePoint = Pick<DirectoryPlace, "latitude" | "longitude">;
const STATE_LABELS = new Map(NIGERIA_STATES.map(({ code, label }) => [code, label]));
const DUPLICATE_RADIUS_METERS = 50;

export function isDirectoryPlace(value: unknown): value is DirectoryPlace {
  if (!value || typeof value !== "object") return false;
  const place = value as Partial<DirectoryPlace>;
  const text = [place.id, place.name, place.kind, place.locality, place.address, place.source, place.attribution];
  if (!text.every((field) => typeof field === "string")) return false;
  if (!place.id?.trim() || !place.name?.trim() || !STATE_LABELS.has(place.state ?? "")) return false;
  if (!Array.isArray(place.aliases) || !place.aliases.every((alias) => typeof alias === "string")) return false;
  return isNigerianPoint(place.latitude, place.longitude);
}

export function isNigerianPoint(latitude: unknown, longitude: unknown): boolean {
  return typeof latitude === "number" && latitude >= 4 && latitude <= 14 &&
    typeof longitude === "number" && longitude >= 2.5 && longitude <= 15;
}

export function areNearbyPlaces(first: PlacePoint, second: PlacePoint): boolean {
  return haversineDistanceMeters(first.latitude, first.longitude, second.latitude, second.longitude) <= DUPLICATE_RADIUS_METERS;
}

export function directoryContext(place: DirectoryPlace): string {
  const area = [place.address, place.locality, STATE_LABELS.get(place.state)]
    .filter((part) => part && part !== place.name);
  return [place.kind.replaceAll("_", " "), [...new Set(area)].join(", ") || "Nigeria"].filter(Boolean).join(" · ");
}

export function directoryKeys(place: DirectoryPlace): string[] {
  const names = [place.name, ...place.aliases].map(normalizePlaceText).filter(Boolean);
  const words = searchableWords(place);
  return [...new Set([...names.map((name) => `name:${name}`), ...words.map((word) => `word:${word}`)])];
}

export function matchesDirectoryTerms(place: DirectoryPlace, terms: readonly string[]): boolean {
  const words = searchableWords(place);
  return terms.every((term) => words.some((word) => word.startsWith(term)));
}

function searchableWords(place: DirectoryPlace): string[] {
  return normalizePlaceText([
    place.name, ...place.aliases, place.address, place.locality, place.state, STATE_LABELS.get(place.state),
  ].join(" ")).split(" ");
}
