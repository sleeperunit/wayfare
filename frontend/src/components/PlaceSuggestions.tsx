import { useEffect, useMemo, useState } from "react";
import { placePin, searchNearbyMapPlaces, type MapPlaceSuggestion } from "../api/geocoder";
import { areNearbyPlaces, placeCreditLabel } from "../domain/directory_places";
import type { CustomEndpointPin } from "../domain/offline_router";
import { normalizePlaceText, resolveStopMatches } from "../domain/place_matching";
import { filterRankedStopSuggestions, type NigeriaStateMeta } from "../packs/nigeria_states";
import type { StopZoneItem } from "../types";
import { IconLocate } from "./Icons";

interface SuggestionProps {
  readonly stops: readonly StopZoneItem[];
  readonly query: string;
  readonly isOnline: boolean;
  readonly region?: NigeriaStateMeta;
  readonly floatingLabel?: string;
  readonly onPick: (label: string, pin: CustomEndpointPin | null, stop?: StopZoneItem) => void;
}

const MAP_DEBOUNCE_MS = 400;

export function PlaceSuggestions({ query, stops, isOnline, region, floatingLabel, onPick }: SuggestionProps) {
  const trimmed = query.trim();
  const matches = useMemo(() => filterRankedStopSuggestions(stops, trimmed), [stops, trimmed]);
  const lookup = useMapPlaces(trimmed.length >= 3 ? trimmed : "", stops, isOnline, region);
  const exact = resolveStopMatches(stops, trimmed)[0];
  const local = <StopOptions stops={stops} matches={matches} onPick={onPick} isPopular={!trimmed} />;
  const places = lookup?.places.filter((place) => !matches.some((stop) =>
    normalizePlaceText(stop.name) === normalizePlaceText(place.label) && areNearbyPlaces(stop, place),
  ));
  const showMapFirst = !exact && !!places?.length;
  if (!matches.length && trimmed.length < 3) return null;
  return (
    <div className={`suggestions-menu${floatingLabel ? " is-floating" : ""}`} role="listbox"
      aria-label={floatingLabel ?? "Matching stops and map places"}>
      {!showMapFirst && local}
      {!lookup ? <div className="field-hint">{isOnline ? "Checking map for places in Nigeria..." : "Checking saved places..."}</div> : null}
      {lookup?.failed ? <div className="field-hint">Map search unavailable. Try again or choose a saved stop.</div> : null}
      {places?.length ? <MapOptions places={places} onPick={onPick} /> : null}
      {showMapFirst && local}
      {!matches.length && lookup && !lookup.failed && !lookup.places.length ? (
        <div className="field-hint">{isOnline ? "No places found. Add the city or tap Street Map to drop a pin." : "No saved stop or place found. Go online or download places in Settings."}</div>
      ) : null}
    </div>
  );
}

function StopOptions({ stops, matches, onPick, isPopular }: Pick<SuggestionProps, "stops" | "onPick"> & {
  readonly matches: readonly StopZoneItem[]; readonly isPopular: boolean;
}) {
  if (!matches.length) return null;
  return <>
    <div className="suggestion-section-label">{isPopular ? "Popular stops across Nigeria" : "Matching stops & parks"}</div>
    {matches.map((stop) => {
      const identified = resolveStopMatches(stops, stop.name)[0]?.slug === stop.slug;
      const pin = identified ? null : {
        label: stop.name, latitude: stop.latitude, longitude: stop.longitude,
        nearestStopSlug: stop.slug, stopSlug: stop.slug,
      };
      return (
        <button key={stop.slug} type="button" role="option" className="suggestion-option"
          onMouseDown={(event) => event.preventDefault()} onClick={() => onPick(stop.name, pin, stop)}>
          <span className="suggestion-primary">{stop.name}</span>
          <span className="suggestion-zone">{identified ? stop.zone_name : `${stop.latitude.toFixed(4)}, ${stop.longitude.toFixed(4)}`}</span>
        </button>
      );
    })}
  </>;
}

function MapOptions({ places, onPick }: Pick<SuggestionProps, "onPick"> & {
  readonly places: readonly MapPlaceSuggestion[];
}) {
  const credits = [...new Set(places.map((place) => place.attribution))];
  return <>
    <div className="suggestion-section-label">Map places · {" "}
      <a className="place-credits" href="/place-sources.html" target="_blank" rel="noreferrer"
        title={credits.join("\n")} onMouseDown={(event) => event.preventDefault()}>
        {placeCreditLabel(credits)}
      </a>
    </div>
    {places.map((place) => {
      const duplicated = places.some((other) => other !== place && other.areaHint === place.areaHint &&
        normalizePlaceText(other.label) === normalizePlaceText(place.label));
      const context = duplicated ? `${place.areaHint} · ${place.latitude.toFixed(4)}, ${place.longitude.toFixed(4)}` : place.areaHint;
      return (
        <button key={place.id} type="button" role="option" className="suggestion-option map-place-option"
          aria-label={`${place.label} ${context}`} aria-description={place.attribution}
          onMouseDown={(event) => event.preventDefault()} onClick={() => onPick(place.label, placePin(place))}>
          <span className="suggestion-primary-with-icon">
            <IconLocate size={13} className="suggestion-place-icon" />
            <span className="suggestion-primary">{place.label}</span>
          </span>
          <span className="place-context">{context}</span>
        </button>
      );
    })}
  </>;
}

function useMapPlaces(query: string, stops: readonly StopZoneItem[], isOnline: boolean, region?: NigeriaStateMeta) {
  const lookup = useMemo(() => ({ query, stops, region, isOnline }), [query, stops, region, isOnline]);
  const [result, setResult] = useState<{
    lookup: typeof lookup; places: readonly MapPlaceSuggestion[]; failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (!lookup.query) return;
    const controller = new AbortController();
    const finish = (places: MapPlaceSuggestion[], failed: boolean): void => {
      if (!controller.signal.aborted) setResult({ lookup, places, failed });
    };
    const debounce = window.setTimeout(() => {
      const showMatches = (places: MapPlaceSuggestion[]) => finish(places, false);
      void searchNearbyMapPlaces(
        lookup.query, lookup.stops, controller.signal, lookup.region, lookup.isOnline, showMatches,
      ).then(showMatches, () => finish([], true));
    }, lookup.isOnline ? MAP_DEBOUNCE_MS : 0);
    return () => {
      controller.abort();
      window.clearTimeout(debounce);
    };
  }, [lookup]);
  if (!query) return { places: [], failed: false };
  return result?.lookup === lookup ? result : null;
}
