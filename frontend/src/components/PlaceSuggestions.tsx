import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useState, type FocusEvent, type KeyboardEvent } from "react";
import { placePin, searchNearbyMapPlaces, type MapPlaceSuggestion } from "../api/geocoder";
import { areNearbyPlaces, placeCreditLabel } from "../domain/directory_places";
import type { CustomEndpointPin } from "../domain/offline_router";
import { normalizePlaceText, resolveStopMatches } from "../domain/place_matching";
import { filterRankedStopSuggestions, type NigeriaStateMeta } from "../packs/nigeria_states";
import type { StopZoneItem } from "../types";
import { IconLocate } from "./Icons";

type Endpoint = "origin" | "destination";

interface PlaceFields {
  readonly stops: readonly StopZoneItem[];
  readonly origin: string;
  readonly destination: string;
  readonly isOnline: boolean;
  readonly region?: NigeriaStateMeta;
  readonly floating?: boolean;
  readonly onBlur?: (input: HTMLInputElement) => void;
  readonly onChange: (field: Endpoint, label: string, pin: CustomEndpointPin | null, stop?: StopZoneItem) => void;
}

interface Suggestion {
  readonly key: string;
  readonly label: string;
  readonly context: string;
  readonly pin: CustomEndpointPin | null;
  readonly stop?: StopZoneItem;
  readonly attribution?: string;
}

interface Popup {
  readonly field: Endpoint;
  readonly cursor?: { query: string; key: string };
}

const MAP_DEBOUNCE_MS = 400;
const BLUR_DELAY_MS = 150;

export function usePlaceSuggestions(props: PlaceFields) {
  const [popup, setPopup] = useState<Popup | null>(null);
  const field = popup?.field;
  const dismiss = () => setPopup(null);
  const { menu, listId, activeId, navigate } = usePlaceMenu(props, popup, setPopup);

  function inputProps(target: Endpoint) {
    const open = !!menu && target === field;
    return {
      role: "combobox", "aria-autocomplete": "list", "aria-expanded": open,
      "aria-controls": open ? listId : undefined, "aria-activedescendant": open ? activeId : undefined,
      value: props[target],
      onFocus: () => setPopup({ field: target }),
      onBlur: ({ currentTarget }: FocusEvent<HTMLInputElement>) => {
        props.onBlur?.(currentTarget);
        window.setTimeout(() => {
          if (document.activeElement === currentTarget) return;
          setPopup((current) => current?.field === target ? null : current);
        }, BLUR_DELAY_MS);
      },
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => navigate(target, event),
      onValueChange: (text: string) => {
        setPopup({ field: target });
        props.onChange(target, text, null);
      },
    } as const;
  }

  return { origin: inputProps("origin"), destination: inputProps("destination"), field, menu, dismiss };
}

function usePlaceMenu(props: PlaceFields, popup: Popup | null, setPopup: (next: Popup | null) => void) {
  const field = popup?.field;
  const query = field ? props[field] : "";
  const listId = `${useId()}-${field}`;
  const results = usePlaceResults(props, field, query.trim());
  const { options, hint } = results;
  const expanded = !!field && (options.length > 0 || !!hint);
  // A partial result can move when the rest of the map search arrives.
  const cursor = popup?.cursor;
  const index = cursor?.query === query ? options.findIndex(({ key }) => key === cursor.key) : -1;
  const active = options[index];
  const activeId = active && `${listId}-${active.key}`;
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
    else if (field && cursor) setPopup({ field });
  }, [activeId, index, cursor, field, setPopup]);

  function pick(option: Suggestion): void {
    if (!field) return;
    props.onChange(field, option.label, option.pin, option.stop);
    setPopup(null);
  }

  function navigate(target: Endpoint, event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
    if (!arrow && (!expanded || target !== field || !["Enter", "Escape"].includes(event.key))) return;
    event.preventDefault();
    event.stopPropagation();
    if (arrow) setPopup(moveCursor(props, target, event.key, target === field ? options : null, index));
    else if (event.key === "Escape") setPopup(null);
    else if (active) pick(active);
  }

  const floatingLabel = props.floating ? `${field === "origin" ? "From" : "To"} suggestions` : undefined;
  const menu = expanded && <PlaceSuggestions key={field} {...results} listId={listId} floatingLabel={floatingLabel}
    active={active} onPick={pick} />;
  return { menu, listId, activeId, navigate };
}

function moveCursor(props: PlaceFields, field: Endpoint, key: string, options: Suggestion[] | null, index: number): Popup {
  const query = props[field];
  const choices = options ?? stopOptions(props.stops, query.trim());
  const current = options ? index : -1;
  const last = choices.length - 1;
  const next = key === "ArrowDown" ? Math.min(current + 1, last) : current < 0 ? last : Math.max(0, current - 1);
  const option = choices[next];
  return { field, cursor: option && { query, key: option.key } };
}

function PlaceSuggestions({ listId, floatingLabel, groups, hint, active, onPick }: ReturnType<typeof usePlaceResults> & {
  readonly listId: string;
  readonly floatingLabel?: string;
  readonly active?: Suggestion;
  readonly onPick: (option: Suggestion) => void;
}) {
  return (
    <div id={listId} className={`suggestions-menu${floatingLabel ? " is-floating" : ""}`} role="listbox"
      aria-label={floatingLabel ?? "Matching stops and map places"}>
      {groups.map(({ name, heading, options }) => options.length > 0 && (
        <Fragment key={name}>
          <div className="suggestion-section-label">{heading}</div>
          {options.map((option) => (
            <button key={option.key} id={`${listId}-${option.key}`} type="button" role="option" tabIndex={-1}
              className={`suggestion-option${option.stop ? "" : " map-place-option"}`}
              aria-selected={option === active} data-active={option === active}
              aria-label={option.stop ? undefined : `${option.label} ${option.context}`} aria-description={option.attribution}
              onMouseDown={(event) => event.preventDefault()} onClick={() => onPick(option)}>
              {option.stop ? <span className="suggestion-primary">{option.label}</span> : (
                <span className="suggestion-primary-with-icon">
                  <IconLocate size={13} className="suggestion-place-icon" />
                  <span className="suggestion-primary">{option.label}</span>
                </span>
              )}
              <span className={option.stop ? "suggestion-zone" : "place-context"}>{option.context}</span>
            </button>
          ))}
        </Fragment>
      ))}
      {hint && <div className="field-hint" role="status">{hint}</div>}
    </div>
  );
}

function usePlaceResults(props: PlaceFields, field: Endpoint | undefined, query: string) {
  const { stops, isOnline } = props;
  const local = useMemo(() => field ? stopOptions(stops, query) : [], [field, stops, query]);
  const lookup = useMapPlaces(props, field, query.length >= 3 ? query : "");
  const exact = useMemo(() => !!resolveStopMatches(stops, query)[0], [stops, query]);
  const places = lookup?.places.filter((place) => !local.some(({ stop }) => stop &&
    normalizePlaceText(stop.name) === normalizePlaceText(place.label) && areNearbyPlaces(stop, place),
  )) ?? [];
  const groups = [
    { name: "stops", heading: query ? "Matching stops & parks" : "Popular stops across Nigeria", options: local },
    { name: "places", heading: <MapHeading places={places} />, options: places.map(mapOption) },
  ];
  if (places.length && !exact) groups.reverse();
  let hint: string | undefined;
  if (!lookup) hint = isOnline ? "Checking map for places in Nigeria..." : "Checking saved places...";
  else if (lookup.failed) hint = "Map search unavailable. Try again or choose a saved stop.";
  else if (query.length >= 3 && !local.length && !places.length) {
    hint = isOnline ? "No places found. Add the city or tap Street Map to drop a pin."
      : "No saved stop or place found. Go online or download places in Settings.";
  }
  return { groups, hint, options: groups.flatMap((group) => group.options) };
}

function MapHeading({ places }: { readonly places: readonly MapPlaceSuggestion[] }) {
  const credits = [...new Set(places.map((place) => place.attribution))];
  return <>Map places · {" "}
    <a className="place-credits" href="/place-sources.html" target="_blank" rel="noreferrer"
      title={credits.join("\n")} onMouseDown={(event) => event.preventDefault()}>
      {placeCreditLabel(credits)}
    </a>
  </>;
}

function stopOptions(stops: readonly StopZoneItem[], query: string): Suggestion[] {
  return filterRankedStopSuggestions(stops, query).map((stop) => {
    const identified = resolveStopMatches(stops, stop.name)[0]?.slug === stop.slug;
    return {
      key: `stop-${encodeURIComponent(stop.slug)}`, label: stop.name, stop,
      context: identified ? stop.zone_name : `${stop.latitude.toFixed(4)}, ${stop.longitude.toFixed(4)}`,
      pin: identified ? null : {
        label: stop.name, latitude: stop.latitude, longitude: stop.longitude,
        nearestStopSlug: stop.slug, stopSlug: stop.slug,
      },
    };
  });
}

function mapOption(place: MapPlaceSuggestion, _index: number, places: MapPlaceSuggestion[]): Suggestion {
  const duplicated = places.some((other) => other !== place && other.areaHint === place.areaHint &&
    normalizePlaceText(other.label) === normalizePlaceText(place.label));
  return {
    key: `place-${encodeURIComponent(place.id)}`, label: place.label, pin: placePin(place), attribution: place.attribution,
    context: duplicated ? `${place.areaHint} · ${place.latitude.toFixed(4)}, ${place.longitude.toFixed(4)}` : place.areaHint,
  };
}

function useMapPlaces({ stops, isOnline, region }: PlaceFields, field: Endpoint | undefined, query: string) {
  const lookup = useMemo(() => ({ query, stops, region, isOnline, field }), [query, stops, region, isOnline, field]);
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
