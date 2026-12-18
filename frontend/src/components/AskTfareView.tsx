import { useEffect, useMemo, useState } from "react";
import {
  formatNearestStopHint,
  type MapPlaceSuggestion,
  searchNearbyMapPlaces,
} from "../api/geocoder";
import type { CustomEndpointPin } from "../domain/offline_router";
import { filterRankedStopSuggestions } from "../packs/nigeria_states";
import type { ItineraryResult, LiveQuestionState, StopZoneItem } from "../types";
import { DissolveInput } from "./DissolveInput";
import { IconArrowRight, IconLocate, IconSearch, IconSwap } from "./Icons";
import { LiveQuestionCard } from "./LiveQuestionCard";
import { RouteSearchResult } from "./RouteSearchResult";

type EndpointField = "origin" | "destination";
type ChangeEndpoint = (value: string, customPin?: CustomEndpointPin | null) => void;

interface RouteSearchFormProps {
  readonly stops: readonly StopZoneItem[];
  readonly originQuery: string;
  readonly destinationQuery: string;
  readonly onOriginChange: ChangeEndpoint;
  readonly onDestinationChange: ChangeEndpoint;
  readonly onSearch: () => void;
  readonly onSwap: () => void;
  readonly onApplyQuickRoute: (origin: string, destination: string) => void;
  readonly searchStatus: "editing" | "searching" | "complete";
  readonly isOnline: boolean;
}

interface AskTfareViewProps extends RouteSearchFormProps {
  readonly onOpenShareFare: () => void;
  readonly itinerary: ItineraryResult | null;
  readonly canAsk: boolean;
  readonly currencySymbol: string;
  readonly liveQuestion: LiveQuestionState | null;
  readonly isOwnLiveQuestion?: boolean;
  readonly isAskingLive: boolean;
  readonly onAskCommutersNearby: () => Promise<void>;
  readonly onRefreshQuestion: () => Promise<void>;
  readonly onAnswerLiveQuestion: (question: LiveQuestionState) => void;
  readonly onDismissQuestion?: () => void;
}

interface SuggestionProps {
  readonly stops: readonly StopZoneItem[];
  readonly query: string;
  readonly isOnline: boolean;
  readonly onPick: (label: string, pin: CustomEndpointPin | null) => void;
}

const MIN_MAP_QUERY_LENGTH = 3;
const LOCAL_MATCH_THRESHOLD = 3;
const MAP_DEBOUNCE_MS = 280;

const SUGGESTION_BLUR_DELAY_MS = 150;

const QUICK_ROUTES: readonly {
  readonly cityTag: string;
  readonly fromShort: string;
  readonly toShort: string;
  readonly origin: string;
  readonly destination: string;
}[] = [
  {
    cityTag: "Lagos",
    fromShort: "Oshodi",
    toShort: "Lekki",
    origin: "Oshodi Transport Interchange",
    destination: "Lekki / Ajah Roundabout",
  },
  {
    cityTag: "Abuja",
    fromShort: "Berger",
    toShort: "Gwagwalada",
    origin: "Berger / Utako Park (Abuja)",
    destination: "Gwagwalada / Lugbe Axis (Abuja)",
  },
  {
    cityTag: "PH",
    fromShort: "Rumuokoro",
    toShort: "Waterlines",
    origin: "Rumuokoro Junction",
    destination: "Waterlines Junction",
  },
  {
    cityTag: "Kano",
    fromShort: "Sabon Gari",
    toShort: "Naibawa",
    origin: "Sabon Gari / New Road Park (Kano)",
    destination: "Naibawa Motor Park (Kano)",
  },
  {
    cityTag: "Enugu",
    fromShort: "Holy Ghost",
    toShort: "Gariki",
    origin: "Holy Ghost / Ogbete Park (Enugu)",
    destination: "Gariki Awkunanaw Park (Enugu)",
  },
  {
    cityTag: "Abia",
    fromShort: "Isi Gate",
    toShort: "Umudike",
    origin: "Isi Gate Central Hub",
    destination: "Umudike / MOUAU Gate",
  },
];

export function AskTfareView(props: AskTfareViewProps) {
  return (
    <section aria-label="Route and fare finder">
      <RouteSearchForm {...props} />
      {props.liveQuestion ? (
        <LiveQuestionCard
          liveQuestion={props.liveQuestion}
          currencySymbol={props.currencySymbol}
          isOwnLiveQuestion={props.isOwnLiveQuestion}
          onAnswerLiveQuestion={props.onAnswerLiveQuestion}
          onRefreshQuestion={props.onRefreshQuestion}
          onDismissQuestion={props.onDismissQuestion}
        />
      ) : null}
      <div data-testid="itinerary-results" aria-live="polite">
        {props.searchStatus === "searching" ? <div className="field-hint">Searching...</div> : null}
        {props.searchStatus === "complete" ? (
          <RouteSearchResult
            itinerary={props.itinerary}
            currencySymbol={props.currencySymbol}
            canAsk={props.canAsk}
            isOnline={props.isOnline}
            isAskingLive={props.isAskingLive}
            onOpenShareFare={props.onOpenShareFare}
            onAskCommutersNearby={props.onAskCommutersNearby}
          />
        ) : null}
      </div>
    </section>
  );
}

function RouteSearchForm(props: RouteSearchFormProps) {
  const [focusedField, setFocusedField] = useState<EndpointField | null>(null);
  const [isPodShaking, setIsPodShaking] = useState(false);
  const isSearching = props.searchStatus === "searching";

  function handleSubmit(submitEvent: React.FormEvent<HTMLFormElement>): void {
    submitEvent.preventDefault();
    if (isSearching) return;
    if (!props.originQuery.trim() || !props.destinationQuery.trim()) {
      setIsPodShaking(true);
      return;
    }
    setFocusedField(null);
    props.onSearch();
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <RouteInputs
        {...props}
        isShaking={isPodShaking}
        onShakeEnd={() => setIsPodShaking(false)}
        focusedField={focusedField}
        setFocusedField={setFocusedField}
      />
      <QuickRoutes onApplyQuickRoute={props.onApplyQuickRoute} />
      <button
        type="submit"
        className="btn btn-primary route-search-btn"
        disabled={isSearching}
        aria-busy={isSearching}
        data-testid="search-routes-btn"
      >
        <IconSearch size={16} />
        <span>Show Route</span>
      </button>
    </form>
  );
}

interface RouteInputsProps extends RouteSearchFormProps {
  readonly isShaking: boolean;
  readonly onShakeEnd: () => void;
  readonly focusedField: EndpointField | null;
  readonly setFocusedField: React.Dispatch<React.SetStateAction<EndpointField | null>>;
}

function RouteInputs(props: RouteInputsProps) {
  const { focusedField, setFocusedField } = props;
  const isOrigin = focusedField === "origin";
  const pickSuggestion: SuggestionProps["onPick"] = (label, pin) => {
    const changeEndpoint = isOrigin ? props.onOriginChange : props.onDestinationChange;
    changeEndpoint(label, pin);
    setFocusedField(null);
  };

  return (
    <>
      <div
        className={`route-pod ${props.isShaking ? "is-shaking" : ""}`}
        onAnimationEnd={props.onShakeEnd}
      >
        <div className="route-spine" aria-hidden="true">
          <span className="spine-origin-dot" />
          <span className="spine-line" />
          <span className="spine-dest-dot" />
        </div>
        <div className="route-inputs-stack">
          <EndpointInput field="origin" {...props} />
          <div className="route-input-divider" role="separator" />
          <EndpointInput field="destination" {...props} />
        </div>
        <SwapButton onSwap={() => { setFocusedField(null); props.onSwap(); }} />
      </div>
      {focusedField ? (
        <RouteSuggestions
          key={focusedField}
          query={isOrigin ? props.originQuery : props.destinationQuery}
          stops={props.stops}
          isOnline={props.isOnline}
          onPick={pickSuggestion}
        />
      ) : null}
    </>
  );
}

function EndpointInput({ field, setFocusedField, ...props }: RouteInputsProps & {
  readonly field: EndpointField;
}) {
  const isOrigin = field === "origin";
  const changeEndpoint = isOrigin ? props.onOriginChange : props.onDestinationChange;
  const inputId = `route-${field}`;
  return (
    <div className="route-input-row">
      <label htmlFor={inputId} className="route-input-label">{isOrigin ? "From" : "To"}</label>
      <DissolveInput
        id={inputId}
        variant="bare"
        clearLabel={isOrigin ? "Clear starting location" : "Clear destination"}
        autoComplete="off"
        required
        value={isOrigin ? props.originQuery : props.destinationQuery}
        onFocus={() => setFocusedField(field)}
        onBlur={() => window.setTimeout(() => {
          setFocusedField((current) => (current === field ? null : current));
        }, SUGGESTION_BLUR_DELAY_MS)}
        onKeyDown={(keyEvent) => {
          if (keyEvent.key === "Escape") setFocusedField(null);
        }}
        onValueChange={(nextText) => {
          setFocusedField(field);
          changeEndpoint(nextText, null);
        }}
        placeholder={isOrigin ? "Starting stop, park, or street..." : "Destination stop, city, or street..."}
      />
    </div>
  );
}

function SwapButton({ onSwap }: Pick<RouteSearchFormProps, "onSwap">) {
  const [isFlipped, setIsFlipped] = useState(false);
  return (
    <button
      type="button"
      className={`swap-btn ${isFlipped ? "is-flipped" : ""}`}
      aria-label="Swap From and To"
      onClick={() => {
        setIsFlipped((wasFlipped) => !wasFlipped);
        onSwap();
      }}
      data-testid="swap-route-btn"
    >
      <IconSwap size={17} />
    </button>
  );
}

function RouteSuggestions({ query, stops, isOnline, onPick }: SuggestionProps) {
  const matchingStops = useMemo(() => filterRankedStopSuggestions(stops, query), [stops, query]);
  const trimmed = query.trim();
  const shouldCheckMap = isOnline && trimmed.length >= MIN_MAP_QUERY_LENGTH &&
    matchingStops.length < LOCAL_MATCH_THRESHOLD &&
    !stops.some((stop) => stop.name.toLowerCase() === trimmed.toLowerCase());
  const places = useMapPlaces(shouldCheckMap ? trimmed : "", stops);
  if (!matchingStops.length && places?.length === 0) return null;

  return (
    <div className="suggestions-menu" role="listbox" aria-label="Matching stops and map places">
      {matchingStops.length > 0 ? (
        <div className="suggestion-section-label">
          {trimmed ? "Matching stops & parks" : "Popular stops across Nigeria"}
        </div>
      ) : null}
      {matchingStops.map((stop) => (
        <button
          key={stop.slug}
          type="button"
          role="option"
          className="suggestion-option"
          onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          onClick={() => onPick(stop.name, null)}
        >
          <span className="suggestion-primary">{stop.name}</span>
          <span className="suggestion-zone">{stop.zone_name}</span>
        </button>
      ))}
      <MapPlaceOptions places={places} onPick={onPick} />
    </div>
  );
}

function useMapPlaces(query: string, stops: readonly StopZoneItem[]): readonly MapPlaceSuggestion[] | null {
  const lookup = useMemo(() => ({ query, stops }), [query, stops]);
  const [matches, setMatches] = useState<{
    readonly lookup: typeof lookup;
    readonly places: readonly MapPlaceSuggestion[];
  } | null>(null);

  useEffect(() => {
    if (!lookup.query) return;
    const controller = new AbortController();
    const finish = (places: readonly MapPlaceSuggestion[]): void => {
      if (!controller.signal.aborted) setMatches({ lookup, places });
    };

    const debounce = window.setTimeout(() => {
      void searchNearbyMapPlaces(lookup.query, lookup.stops, controller.signal)
        .then(finish, () => finish([]));
    }, MAP_DEBOUNCE_MS);
    return () => {
      controller.abort();
      window.clearTimeout(debounce);
    };
  }, [lookup]);

  // Hide the previous matches even during the debounce, before the new effect runs.
  if (!query) return [];
  return matches?.lookup === lookup ? matches.places : null;
}

function MapPlaceOptions({ places, onPick }: Pick<SuggestionProps, "onPick"> & {
  readonly places: readonly MapPlaceSuggestion[] | null;
}) {
  if (!places) return <div className="suggestion-section-label">Checking map for nearby places...</div>;
  if (!places.length) return null;
  return (
    <>
      <div className="suggestion-section-label">Map places near stops</div>
      {places.map((place) => (
        <button
          key={place.id}
          type="button"
          role="option"
          className="suggestion-option"
          onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          onClick={() => onPick(place.label, {
            label: place.label,
            latitude: place.latitude,
            longitude: place.longitude,
            nearestStopSlug: place.nearestStop.slug,
          })}
        >
          <span className="suggestion-primary-with-icon">
            <IconLocate size={13} className="suggestion-place-icon" />
            <span className="suggestion-primary">{place.label}</span>
          </span>
          <span className="suggestion-zone">{formatNearestStopHint(place)}</span>
        </button>
      ))}
    </>
  );
}

function QuickRoutes({ onApplyQuickRoute }: Pick<RouteSearchFormProps, "onApplyQuickRoute">) {
  return (
    <div className="preset-strip" role="group" aria-label="Popular routes">
      {QUICK_ROUTES.map((preset) => (
        <button
          key={`${preset.cityTag}-${preset.fromShort}-${preset.toShort}`}
          type="button"
          className="preset-pill"
          aria-label={`${preset.cityTag}: ${preset.fromShort} to ${preset.toShort}`}
          onClick={() => onApplyQuickRoute(preset.origin, preset.destination)}
        >
          <span style={{ color: "var(--accent-emerald)" }}>{preset.cityTag}</span>
          <span>{preset.fromShort}</span>
          <IconArrowRight size={11} />
          <span>{preset.toShort}</span>
        </button>
      ))}
    </div>
  );
}
