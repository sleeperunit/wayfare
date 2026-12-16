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
import {
  formatConditionLabel,
  formatDurationMinutes,
  formatVehicleModeLabel,
  IconArrowRight,
  IconLocate,
  IconPlus,
  IconRadar,
  IconSearch,
  IconSwap,
  IconVehicle,
} from "./Icons";

interface AskTfareViewProps {
  readonly stops: readonly StopZoneItem[];
  readonly originQuery: string;
  readonly destinationQuery: string;
  readonly onOriginChange: (value: string, customPin?: CustomEndpointPin | null) => void;
  readonly onDestinationChange: (value: string, customPin?: CustomEndpointPin | null) => void;
  readonly onSearch: () => void;
  readonly onApplyQuickRoute: (origin: string, destination: string) => void;
  readonly onOpenShareFare: (origin?: string, destination?: string) => void;
  readonly itineraries: readonly ItineraryResult[];
  readonly selectedItineraryIndex: number;
  readonly onSelectItinerary: (index: number) => void;
  readonly currencySymbol: string;
  readonly isOnline: boolean;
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

export function AskTfareView({
  stops,
  originQuery,
  destinationQuery,
  onOriginChange,
  onDestinationChange,
  onSearch,
  onApplyQuickRoute,
  onOpenShareFare,
  itineraries,
  selectedItineraryIndex,
  onSelectItinerary,
  currencySymbol,
  isOnline,
  liveQuestion,
  isOwnLiveQuestion = false,
  isAskingLive,
  onAskCommutersNearby,
  onRefreshQuestion,
  onAnswerLiveQuestion,
  onDismissQuestion,
}: AskTfareViewProps) {
  const [focusedField, setFocusedField] = useState<"origin" | "destination" | null>(null);
  const [isSwapFlipped, setIsSwapFlipped] = useState(false);
  const [isPodShaking, setIsPodShaking] = useState(false);
  const [mapPlaces, setMapPlaces] = useState<readonly MapPlaceSuggestion[]>([]);
  const [isSearchingMap, setIsSearchingMap] = useState(false);

  const activeQuery = focusedField === "origin" ? originQuery : destinationQuery;

  const matchingSuggestions = useMemo(() => {
    if (!focusedField) {
      return [];
    }
    return filterRankedStopSuggestions(stops, activeQuery, 6);
  }, [activeQuery, focusedField, stops]);

  // Live map lookup for unseeded places when typing >= 3 characters
  useEffect(() => {
    const trimmed = activeQuery.trim();
    if (!focusedField || !isOnline || trimmed.length < 3 || matchingSuggestions.length >= 3) {
      setMapPlaces([]);
      setIsSearchingMap(false);
      return;
    }
    const exactMatch = stops.some((stop) => stop.name.toLowerCase() === trimmed.toLowerCase());
    if (exactMatch) {
      setMapPlaces([]);
      setIsSearchingMap(false);
      return;
    }
    const controller = new AbortController();
    setIsSearchingMap(true);
    const timer = window.setTimeout(() => {
      void searchNearbyMapPlaces(trimmed, stops, controller.signal)
        .then((places) => {
          if (!controller.signal.aborted) {
            setMapPlaces(places);
            setIsSearchingMap(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setIsSearchingMap(false);
          }
        });
    }, 280);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [activeQuery, focusedField, isOnline, matchingSuggestions.length, stops]);

  const triggerPodShake = (): void => {
    setIsPodShaking(false);
    window.requestAnimationFrame(() => {
      setIsPodShaking(true);
      window.setTimeout(() => setIsPodShaking(false), 430);
    });
  };

  const handleFormSubmit = (submitEvent: React.FormEvent<HTMLFormElement>): void => {
    submitEvent.preventDefault();
    if (!originQuery.trim() || !destinationQuery.trim()) {
      triggerPodShake();
      return;
    }
    setFocusedField(null);
    onSearch();
  };

  const handleSwapEndpoints = (): void => {
    setIsSwapFlipped((prev) => !prev);
    onApplyQuickRoute(destinationQuery, originQuery);
  };

  const pickSuggestion = (stopName: string): void => {
    if (focusedField === "origin") {
      onOriginChange(stopName, null);
    } else if (focusedField === "destination") {
      onDestinationChange(stopName, null);
    }
    setFocusedField(null);
  };

  const pickMapPlace = (place: MapPlaceSuggestion): void => {
    const pin: CustomEndpointPin = {
      label: place.label,
      latitude: place.latitude,
      longitude: place.longitude,
      nearestStopSlug: place.nearestStop.slug,
    };
    if (focusedField === "origin") {
      onOriginChange(place.label, pin);
    } else if (focusedField === "destination") {
      onDestinationChange(place.label, pin);
    }
    setFocusedField(null);
  };

  const getStrategyTagClass = (label: string): string => {
    const lower = label.toLowerCase();
    if (lower.includes("cheap")) return "strategy-tag is-cheapest";
    if (lower.includes("change") || lower.includes("direct")) return "strategy-tag is-direct";
    return "strategy-tag";
  };

  const displaySummary =
    liveQuestion?.analysis ??
    (liveQuestion?.cached_summary && liveQuestion.cached_summary.sample_count > 0
      ? liveQuestion.cached_summary
      : null);

  const showSuggestionsBox =
    Boolean(focusedField) &&
    (matchingSuggestions.length > 0 || mapPlaces.length > 0 || isSearchingMap);

  return (
    <section aria-label="Route and fare finder">
      <form onSubmit={handleFormSubmit} noValidate>
        <div className={`route-pod ${isPodShaking ? "is-shaking" : ""}`}>
          <div className="route-spine" aria-hidden="true">
            <span className="spine-origin-dot" />
            <span className="spine-line" />
            <span className="spine-dest-dot" />
          </div>

          <div className="route-inputs-stack">
            <div className="route-input-row">
              <label htmlFor="route-origin" className="route-input-label">
                From
              </label>
              <DissolveInput
                id="route-origin"
                variant="bare"
                clearLabel="Clear starting location"
                autoComplete="off"
                required
                value={originQuery}
                onFocus={() => setFocusedField("origin")}
                onBlur={() =>
                  window.setTimeout(
                    () => setFocusedField((curr) => (curr === "origin" ? null : curr)),
                    150,
                  )
                }
                onKeyDown={(e) => {
                  if (e.key === "Escape") setFocusedField(null);
                }}
                onValueChange={(val) => onOriginChange(val, null)}
                placeholder="Starting stop, park, or street..."
              />
            </div>

            <div className="route-input-divider" role="separator" />

            <div className="route-input-row">
              <label htmlFor="route-destination" className="route-input-label">
                To
              </label>
              <DissolveInput
                id="route-destination"
                variant="bare"
                clearLabel="Clear destination"
                autoComplete="off"
                required
                value={destinationQuery}
                onFocus={() => setFocusedField("destination")}
                onBlur={() =>
                  window.setTimeout(
                    () => setFocusedField((curr) => (curr === "destination" ? null : curr)),
                    150,
                  )
                }
                onKeyDown={(e) => {
                  if (e.key === "Escape") setFocusedField(null);
                }}
                onValueChange={(val) => onDestinationChange(val, null)}
                placeholder="Destination stop, city, or street..."
              />
            </div>
          </div>

          <button
            type="button"
            className={`swap-btn ${isSwapFlipped ? "is-flipped" : ""}`}
            aria-label="Swap From and To"
            onClick={handleSwapEndpoints}
            data-testid="swap-route-btn"
          >
            <IconSwap size={17} />
          </button>
        </div>

        {showSuggestionsBox ? (
          <div className="suggestions-menu" role="listbox" aria-label="Matching stops and map places">
            {matchingSuggestions.length > 0 ? (
              <>
                <div className="suggestion-section-label">
                  {activeQuery.trim() ? "Matching stops & parks" : "Popular stops across Nigeria"}
                </div>
                {matchingSuggestions.map((stop) => (
                  <button
                    key={stop.slug}
                    type="button"
                    role="option"
                    className="suggestion-option"
                    onMouseDown={(mouseEvent) => {
                      mouseEvent.preventDefault();
                      pickSuggestion(stop.name);
                    }}
                  >
                    <span className="suggestion-primary">{stop.name}</span>
                    <span className="suggestion-zone">{stop.zone_name}</span>
                  </button>
                ))}
              </>
            ) : null}

            {mapPlaces.length > 0 ? (
              <>
                <div className="suggestion-section-label">Map places near stops</div>
                {mapPlaces.map((place) => (
                  <button
                    key={place.id}
                    type="button"
                    role="option"
                    className="suggestion-option"
                    onMouseDown={(mouseEvent) => {
                      mouseEvent.preventDefault();
                      pickMapPlace(place);
                    }}
                  >
                    <span className="suggestion-primary-with-icon">
                      <IconLocate size={13} className="suggestion-place-icon" />
                      <span className="suggestion-primary">{place.label}</span>
                    </span>
                    <span className="suggestion-zone">{formatNearestStopHint(place)}</span>
                  </button>
                ))}
              </>
            ) : isSearchingMap ? (
              <div className="suggestion-section-label">Checking map for nearby places...</div>
            ) : null}
          </div>
        ) : null}

        <div className="preset-strip" role="group" aria-label="Popular routes">
          {QUICK_ROUTES.map((preset) => (
            <button
              key={`${preset.cityTag}-${preset.fromShort}-${preset.toShort}`}
              type="button"
              className="preset-pill"
              onClick={() => onApplyQuickRoute(preset.origin, preset.destination)}
            >
              <span style={{ color: "var(--accent-emerald)" }}>{preset.cityTag}</span>
              <span>{preset.fromShort}</span>
              <IconArrowRight size={11} />
              <span>{preset.toShort}</span>
            </button>
          ))}
        </div>

        <div className="action-grid">
          <button
            type="submit"
            className="btn btn-primary action-grid-primary"
            data-testid="search-routes-btn"
          >
            <IconSearch size={16} />
            <span>Show Route</span>
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (!originQuery.trim() || !destinationQuery.trim()) {
                triggerPodShake();
                return;
              }
              onOpenShareFare(originQuery.trim(), destinationQuery.trim());
            }}
            data-testid="set-route-fare-btn"
          >
            <IconPlus size={15} />
            <span>Set Fare</span>
          </button>
          <button
            type="button"
            className="btn btn-signal"
            disabled={!isOnline || isAskingLive}
            onClick={() => {
              if (!originQuery.trim() || !destinationQuery.trim()) {
                triggerPodShake();
                return;
              }
              void onAskCommutersNearby();
            }}
            data-testid="ask-nearby-btn"
          >
            <IconRadar size={16} />
            <span>{isAskingLive ? "Asking..." : "Ask People"}</span>
          </button>
        </div>
      </form>

      {liveQuestion ? (
        <div className="telemetry-card" data-testid="live-question-card">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.65rem",
              marginBottom: "0.45rem",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: "0.73rem",
                  fontWeight: 700,
                  color: "var(--accent-amber)",
                }}
              >
                {liveQuestion.analysis ? "Recent Commuter Answers" : "Live Fare Question"}
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "0.35rem",
                  fontWeight: 700,
                  fontSize: "0.92rem",
                  marginTop: "0.14rem",
                }}
              >
                <span>{liveQuestion.origin_label}</span>
                <IconArrowRight size={13} />
                <span>{liveQuestion.destination_label}</span>
              </div>
            </div>
            <div style={{ display: "flex", gap: "0.45rem" }}>
              {!isOwnLiveQuestion ? (
                <button
                  type="button"
                  className="btn"
                  style={{ padding: "0.4rem 0.72rem", fontSize: "0.79rem" }}
                  onClick={() => onAnswerLiveQuestion(liveQuestion)}
                  data-testid="live-question-add-fare-btn"
                >
                  Add Fare
                </button>
              ) : null}
              <button
                type="button"
                className="btn"
                style={{ padding: "0.4rem 0.72rem", fontSize: "0.79rem" }}
                onClick={() => void onRefreshQuestion()}
              >
                Refresh
              </button>
              {isOwnLiveQuestion && onDismissQuestion ? (
                <button
                  type="button"
                  className="btn"
                  style={{ padding: "0.4rem 0.72rem", fontSize: "0.79rem" }}
                  onClick={onDismissQuestion}
                  data-testid="dismiss-live-question-btn"
                >
                  Dismiss
                </button>
              ) : null}
            </div>
          </div>

          {displaySummary ? (
            <div data-testid="live-analysis-summary" style={{ marginTop: "0.55rem" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "0.5rem",
                }}
              >
                <strong className="tabular-nums" style={{ fontSize: "1.08rem" }}>
                  Median {currencySymbol}
                  {displaySummary.median_fare}
                </strong>
                <span className="suggestion-zone tabular-nums">
                  {displaySummary.sample_count}{" "}
                  {displaySummary.sample_count === 1 ? "report" : "reports"}
                </span>
              </div>

              <div className="fare-spectrum-bar tabular-nums">
                <div className="spectrum-stat">
                  <div className="spectrum-stat-label">Lowest</div>
                  <div className="spectrum-stat-val">
                    {currencySymbol}
                    {displaySummary.min_fare}
                  </div>
                </div>
                <div className="spectrum-stat">
                  <div className="spectrum-stat-label">Typical</div>
                  <div className="spectrum-stat-val" style={{ color: "var(--accent-emerald)" }}>
                    {currencySymbol}
                    {displaySummary.median_fare}
                  </div>
                </div>
                <div className="spectrum-stat">
                  <div className="spectrum-stat-label">Highest</div>
                  <div className="spectrum-stat-val">
                    {currencySymbol}
                    {displaySummary.max_fare}
                  </div>
                </div>
              </div>

              {displaySummary.dominant_conditions.length > 0 ? (
                <p className="field-hint" style={{ margin: "0.6rem 0 0" }}>
                  Traffic / Weather:{" "}
                  {displaySummary.dominant_conditions.map(formatConditionLabel).join(", ")}
                </p>
              ) : null}

              {displaySummary.landmark_tips.length > 0 ? (
                <p
                  className="boarding-note"
                  style={{ margin: "0.38rem 0 0", color: "var(--ink-primary)" }}
                >
                  Tip: {displaySummary.landmark_tips[0]}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="field-hint" style={{ margin: "0.3rem 0 0" }}>
              {liveQuestion.dispatched_count > 0
                ? `Asked ${liveQuestion.dispatched_count} people near this route. Tap Refresh in a moment to see replies.`
                : isOwnLiveQuestion
                  ? "Waiting for riders in that area to share what they paid. Tap Refresh to check for new replies."
                  : "Question posted for this route. Tap Add Fare if you know what this route costs today."}
            </p>
          )}
        </div>
      ) : null}

      <div className="itinerary-stack" data-testid="itinerary-results">
        {itineraries.length === 0 ? (
          <div
            style={{
              textAlign: "center",
              padding: "1.25rem 0.95rem",
              borderRadius: "var(--radius-md)",
              border: "1px dashed var(--border-strong)",
              background: "var(--surface-card)",
            }}
          >
            <p className="field-hint" style={{ margin: "0 0 0.75rem" }}>
              No saved route matches that exact pair yet. Set the fare you paid to add this route,
              or ask commuters in that area.
            </p>
            <div className="chip-row" style={{ justifyContent: "center" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onOpenShareFare(originQuery, destinationQuery)}
              >
                <IconPlus size={15} />
                <span>Set Fare</span>
              </button>
              <button
                type="button"
                className="btn btn-signal"
                disabled={!isOnline || isAskingLive}
                onClick={() => {
                  if (!originQuery.trim() || !destinationQuery.trim()) {
                    triggerPodShake();
                    return;
                  }
                  void onAskCommutersNearby();
                }}
              >
                <IconRadar size={15} />
                <span>Ask People</span>
              </button>
            </div>
          </div>
        ) : (
          itineraries.map((option, optionIndex) => {
            const isSelected = selectedItineraryIndex === optionIndex;
            const isDirectSingleLeg = option.legs.length === 1;
            const singleLeg = isDirectSingleLeg ? option.legs[0]! : null;

            return (
              <article
                key={`${option.strategyLabel}-${optionIndex}`}
                className={`itinerary-card ${isSelected ? "is-selected" : ""}`}
                onClick={() => onSelectItinerary(optionIndex)}
                data-testid="itinerary-card"
              >
                <div className="itinerary-top">
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                    <span className={getStrategyTagClass(option.strategyLabel)}>
                      {isDirectSingleLeg && optionIndex === 0 ? "Direct" : option.strategyLabel}
                    </span>
                    <span className="field-hint tabular-nums">
                      ~{formatDurationMinutes(option.totalMinutes)}
                      {option.transferCount > 0
                        ? ` · ${option.transferCount} ${option.transferCount === 1 ? "change" : "changes"}`
                        : ""}
                    </span>
                  </div>
                  {option.totalFareMax <= 0 ? (
                    <span className="unpriced-badge">No fare set yet</span>
                  ) : option.hasUnpricedLegs ? (
                    <div className="fare-range-display tabular-nums">
                      {currencySymbol}
                      {option.totalFareMin}+
                    </div>
                  ) : (
                    <div className="fare-range-display tabular-nums">
                      {option.totalFareMin === option.totalFareMax
                        ? `${currencySymbol}${option.totalFareMin}`
                        : `${currencySymbol}${option.totalFareMin} – ${currencySymbol}${option.totalFareMax}`}
                    </div>
                  )}
                </div>

                {option.totalFareMax <= 0 || option.hasUnpricedLegs ? (
                  <div className="card-fare-actions">
                    <span className="field-hint" style={{ margin: 0 }}>
                      {option.totalFareMax <= 0
                        ? "Know the current fare?"
                        : "Part of this trip has no fare yet."}
                    </span>
                    <div className="card-fare-btns">
                      <button
                        type="button"
                        className="btn btn-pill btn-primary"
                        onClick={(clickEvt) => {
                          clickEvt.stopPropagation();
                          const firstName = option.legs[0]?.originName ?? originQuery;
                          const lastName =
                            option.legs[option.legs.length - 1]?.destinationName ?? destinationQuery;
                          onOpenShareFare(firstName, lastName);
                        }}
                        data-testid="card-set-fare-btn"
                      >
                        <IconPlus size={13} />
                        <span>Set Fare</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-pill btn-signal"
                        disabled={!isOnline || isAskingLive}
                        onClick={(clickEvt) => {
                          clickEvt.stopPropagation();
                          void onAskCommutersNearby();
                        }}
                        data-testid="card-ask-fare-btn"
                      >
                        <IconRadar size={13} />
                        <span>Ask</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="card-fare-actions is-priced">
                    <span className="field-hint" style={{ margin: 0 }}>
                      Reported by commuters
                    </span>
                    <button
                      type="button"
                      className="btn btn-pill"
                      onClick={(clickEvt) => {
                        clickEvt.stopPropagation();
                        const firstName = option.legs[0]?.originName ?? originQuery;
                        const lastName =
                          option.legs[option.legs.length - 1]?.destinationName ?? destinationQuery;
                        onOpenShareFare(firstName, lastName);
                      }}
                    >
                      Update Fare
                    </button>
                  </div>
                )}

                {singleLeg ? (
                  <div style={{ marginTop: "0.68rem" }}>
                    <div className="leg-step-title" style={{ marginBottom: "0.45rem" }}>
                      <span>{singleLeg.originName}</span>
                      <IconArrowRight size={13} />
                      <span>{singleLeg.destinationName}</span>
                    </div>
                    <div className="chain-row" style={{ marginTop: 0 }}>
                      {singleLeg.vehicleModes.map((mode) => (
                        <span key={mode} className="mode-badge">
                          <IconVehicle mode={mode} size={14} />
                          <span>{formatVehicleModeLabel(mode)}</span>
                        </span>
                      ))}
                    </div>
                    {singleLeg.calloutLabel.trim().length > 0 ? (
                      <div className="callout-badge" data-testid="driver-callout-badge">
                        Tell driver: &ldquo;{singleLeg.calloutLabel.trim()}&rdquo;
                      </div>
                    ) : null}
                    <div className="boarding-note">{singleLeg.boardingHint}</div>
                  </div>
                ) : (
                  <ol className="leg-timeline">
                    {option.legs.map((leg, legIndex) => {
                      const primaryMode =
                        leg.legKind === "walk_transfer" ? "walk" : (leg.vehicleModes[0] ?? "bus");
                      return (
                        <li
                          key={`${leg.originSlug}-${leg.destinationSlug}-${legIndex}`}
                          className={`leg-step ${leg.legKind === "walk_transfer" ? "is-walk" : ""}`}
                        >
                          <div className="leg-step-title">
                            <span>{leg.originName}</span>
                            <IconArrowRight size={13} />
                            <span>{leg.destinationName}</span>
                          </div>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              flexWrap: "wrap",
                              gap: "0.42rem",
                              marginTop: "0.34rem",
                            }}
                          >
                            <span
                              className={`mode-badge ${leg.legKind === "walk_transfer" ? "is-walk" : ""}`}
                            >
                              <IconVehicle mode={primaryMode} size={13} />
                              <span>
                                {leg.legKind === "walk_transfer"
                                  ? `Walk ${formatDurationMinutes(leg.estimatedMinutes)}`
                                  : leg.vehicleModes.map(formatVehicleModeLabel).join(" / ")}
                              </span>
                            </span>
                            {leg.legKind === "transit" ? (
                              <span className="callout-badge tabular-nums" style={{ marginTop: 0 }}>
                                {leg.calloutLabel.trim().length > 0 ? (
                                  <>Tell driver: &ldquo;{leg.calloutLabel.trim()}&rdquo; &middot; </>
                                ) : null}
                                {leg.fareMax <= 0
                                  ? "No fare set"
                                  : leg.fareMin === leg.fareMax
                                    ? `${currencySymbol}${leg.fareMin}`
                                    : `${currencySymbol}${leg.fareMin}–${currencySymbol}${leg.fareMax}`}
                              </span>
                            ) : null}
                          </div>
                          <div className="boarding-note">{leg.boardingHint}</div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
