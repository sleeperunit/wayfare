import { useState } from "react";
import { usePlaceSuggestions } from "./PlaceSuggestions";
import type { NigeriaStateMeta } from "../packs/nigeria_states";
import type { CustomEndpointPin } from "../domain/offline_router";
import type { ItineraryResult, LiveQuestionState, StopZoneItem } from "../types";
import { DissolveInput } from "./DissolveInput";
import { IconArrowRight, IconSearch, IconSwap } from "./Icons";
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
  readonly region?: NigeriaStateMeta;
  readonly searchHint?: string;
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
    toShort: "Ajah",
    origin: "Oshodi Transport Interchange",
    destination: "Ajah Roundabout (Lagos)",
  },
  {
    cityTag: "Abuja",
    fromShort: "Berger",
    toShort: "Gwagwalada",
    origin: "Berger Roundabout (Abuja)",
    destination: "Gwagwalada Junction (Abuja)",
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
  const suggestions = usePlaceSuggestions({
    stops: props.stops, isOnline: props.isOnline, region: props.region,
    origin: props.originQuery, destination: props.destinationQuery,
    onChange(field, label, pin) {
      const changeEndpoint = field === "origin" ? props.onOriginChange : props.onDestinationChange;
      changeEndpoint(label, pin);
    },
  });
  const [isPodShaking, setIsPodShaking] = useState(false);
  const isSearching = props.searchStatus === "searching";

  function handleSubmit(submitEvent: React.FormEvent<HTMLFormElement>): void {
    submitEvent.preventDefault();
    if (isSearching) return;
    if (!props.originQuery.trim() || !props.destinationQuery.trim()) {
      setIsPodShaking(true);
      return;
    }
    suggestions.dismiss();
    props.onSearch();
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <RouteInputs
        suggestions={suggestions}
        isShaking={isPodShaking}
        onShakeEnd={() => setIsPodShaking(false)}
        onSwap={props.onSwap}
      />
      {props.searchHint ? <div role="status" className="field-hint">{props.searchHint}</div> : null}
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

interface RouteInputsProps {
  readonly isShaking: boolean;
  readonly onShakeEnd: () => void;
  readonly onSwap: () => void;
  readonly suggestions: ReturnType<typeof usePlaceSuggestions>;
}

function RouteInputs(props: RouteInputsProps) {
  const { suggestions } = props;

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
          <EndpointInput field="origin" suggestions={suggestions} />
          <div className="route-input-divider" role="separator" />
          <EndpointInput field="destination" suggestions={suggestions} />
        </div>
        <SwapButton onSwap={() => { suggestions.dismiss(); props.onSwap(); }} />
      </div>
      {suggestions.menu}
    </>
  );
}

function EndpointInput({ field, suggestions }: Pick<RouteInputsProps, "suggestions"> & {
  readonly field: EndpointField;
}) {
  const isOrigin = field === "origin";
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
        {...suggestions[field]}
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
