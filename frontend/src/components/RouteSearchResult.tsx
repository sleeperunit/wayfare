import { useId } from "react";
import type { ItineraryResult, RouteLegOption } from "../types";
import {
  formatDurationMinutes,
  formatVehicleModeLabel,
  IconArrowRight,
  IconPlus,
  IconRadar,
  IconVehicle,
} from "./Icons";

interface FareActionProps {
  readonly canAsk: boolean;
  readonly isOnline: boolean;
  readonly isAskingLive: boolean;
  readonly onOpenShareFare: () => void;
  readonly onAskCommutersNearby: () => Promise<void>;
}

interface RouteSearchResultProps extends FareActionProps {
  readonly itinerary: ItineraryResult | null;
  readonly currencySymbol: string;
}

type FareStatus = "walking" | "unpriced" | "partial" | "priced";

interface RouteSummaryProps {
  readonly itinerary: ItineraryResult;
  readonly currencySymbol: string;
  readonly fareStatus: FareStatus;
}

interface LegProps {
  readonly leg: RouteLegOption;
  readonly currencySymbol: string;
  readonly isConnection: boolean;
}

const ESTIMATED_ROUTE = "Estimated route";
const FARE_ACTION_LABELS = {
  empty: "Add Route & Fare",
  unpriced: "Set Fare",
  partial: "Set Fare",
  priced: "Update Fare",
} as const;

export function RouteSearchResult({ itinerary, currencySymbol, ...actions }: RouteSearchResultProps) {
  if (!itinerary?.legs.length) {
    return (
      <div className="empty-route">
        <div className="field-hint">No saved route matches these places yet.</div>
        <FareActions {...actions} status="empty" />
      </div>
    );
  }

  const fareStatus = getFareStatus(itinerary);
  return (
    <article className="itinerary-card" data-testid="itinerary-card">
      <RouteSummary itinerary={itinerary} currencySymbol={currencySymbol} fareStatus={fareStatus} />
      {fareStatus !== "walking" ? <FareActions {...actions} status={fareStatus} /> : null}
      <RouteLegs legs={itinerary.legs} currencySymbol={currencySymbol} />
    </article>
  );
}

function FareActions({
  status, canAsk, isOnline, isAskingLive, onOpenShareFare, onAskCommutersNearby,
}: FareActionProps & { readonly status: keyof typeof FARE_ACTION_LABELS }) {
  const hintId = useId();
  const isPriced = status === "priced";
  return (
    <div className="card-fare-actions">
      <button
        type="button"
        className={isPriced ? "btn btn-pill" : "btn btn-pill btn-primary"}
        onClick={() => onOpenShareFare()}
        data-testid="set-route-fare-btn"
      >
        {!isPriced ? <IconPlus size={13} /> : null}
        <span>{FARE_ACTION_LABELS[status]}</span>
      </button>
      <button
        type="button"
        className="btn btn-pill btn-signal"
        disabled={!canAsk || !isOnline || isAskingLive}
        aria-busy={isAskingLive}
        aria-describedby={canAsk ? undefined : hintId}
        onClick={() => void onAskCommutersNearby()}
        data-testid="ask-nearby-btn"
      >
        <IconRadar size={15} />
        <span>{isAskingLive ? "Asking..." : "Ask People"}</span>
      </button>
      {!canAsk ? (
        <span className="field-hint" id={hintId}>
          Select both stops or map places to ask people nearby.
        </span>
      ) : null}
    </div>
  );
}

function getFareStatus(itinerary: ItineraryResult): FareStatus {
  const transitLegs = itinerary.legs.filter((leg) => leg.legKind === "transit");
  if (!transitLegs.length) return "walking";
  if (itinerary.totalFareMax <= 0) return "unpriced";
  const hasMissingFare = itinerary.hasUnpricedLegs ?? transitLegs.some((leg) => leg.fareMax <= 0);
  return hasMissingFare ? "partial" : "priced";
}

function RouteSummary({ itinerary, currencySymbol, fareStatus }: RouteSummaryProps) {
  const { strategyLabel, transferCount, totalMinutes } = itinerary;
  const isEstimated = strategyLabel === ESTIMATED_ROUTE;
  return (
    <>
      <div className="itinerary-top">
        <div className="route-strategy">
          <span className={strategyLabel === "Direct" ? "strategy-tag is-direct" : "strategy-tag"}>
            {strategyLabel}
          </span>
          <span className="field-hint tabular-nums">
            ~{formatDurationMinutes(totalMinutes)}
            {transferCount > 0 ? ` · ${transferCount} ${transferCount === 1 ? "change" : "changes"}` : ""}
          </span>
        </div>
        <RouteFare itinerary={itinerary} currencySymbol={currencySymbol} fareStatus={fareStatus} />
      </div>
      {(isEstimated || itinerary.legs.some((leg) => leg.isInferred)) && fareStatus !== "walking" ? (
        <div className="boarding-note">Service is not confirmed. Check with the driver before boarding.</div>
      ) : null}
      {itinerary.legs.some((leg) => leg.hasRoadPreview || leg.roadSection) ? (
        <div className="boarding-note">Driving route only, not a verified transit route.</div>
      ) : null}
      {itinerary.legs.some((leg) => leg.legKind === "transit" && !leg.corridorSlug && !leg.hasRoadPreview && !leg.roadSection) ? (
        <div className="boarding-note">Distance and time are estimates. No road directions yet.</div>
      ) : null}
      {fareStatus === "partial" ? (
        <div className="boarding-note">Part of this trip has no fare yet.</div>
      ) : null}
    </>
  );
}

function RouteFare({ itinerary, currencySymbol, fareStatus }: RouteSummaryProps) {
  if (fareStatus === "walking") return null;
  if (fareStatus === "unpriced") return <span className="unpriced-badge">No fare set yet</span>;
  const { strategyLabel, totalFareMin, totalFareMax } = itinerary;
  return (
    <div className="fare-range-display tabular-nums">
      {strategyLabel === ESTIMATED_ROUTE ? <span className="field-hint">Estimated fare </span> : null}
      {fareStatus === "partial"
        ? `${currencySymbol}${totalFareMin}+`
        : formatFare(currencySymbol, totalFareMin, totalFareMax)}
    </div>
  );
}

function formatFare(currencySymbol: string, minimum: number, maximum: number): string {
  if (maximum <= 0) return "No fare set";
  if (minimum === maximum) return `${currencySymbol}${minimum}`;
  return `${currencySymbol}${minimum} – ${currencySymbol}${maximum}`;
}

function RouteLegs({ legs, currencySymbol }: Pick<ItineraryResult, "legs"> & {
  readonly currencySymbol: string;
}) {
  const [firstLeg] = legs;
  if (legs.length === 1 && firstLeg) {
    return (
      <div className="single-leg">
        <LegDetails leg={firstLeg} currencySymbol={currencySymbol} isConnection={false} />
      </div>
    );
  }
  return (
    <ol className="leg-timeline">
      {legs.map((leg, legIndex) => (
        <li
          key={`${leg.originSlug}-${leg.destinationSlug}-${legIndex}`}
          className={leg.legKind === "walk_transfer" ? "leg-step is-walk" : "leg-step"}
        >
          <LegDetails leg={leg} currencySymbol={currencySymbol} isConnection />
        </li>
      ))}
    </ol>
  );
}

function LegDetails({ leg, currencySymbol, isConnection }: LegProps) {
  const isWalking = leg.legKind === "walk_transfer";
  const callout = leg.calloutLabel.trim();
  return (
    <>
      <div className="leg-step-title">
        <span>{leg.originName}</span>
        <IconArrowRight size={13} />
        <span>{leg.destinationName}</span>
      </div>
      <div className="chain-row">
        <LegModes leg={leg} isConnection={isConnection} />
        {!isWalking && (callout || isConnection) ? (
          <span className="callout-badge tabular-nums" data-testid={callout ? "driver-callout-badge" : undefined}>
            {callout ? `Tell driver: “${callout}”` : null}
            {callout && isConnection ? " · " : null}
            {isConnection ? formatFare(currencySymbol, leg.fareMin, leg.fareMax) : null}
          </span>
        ) : null}
      </div>
      <div className="boarding-note">{leg.boardingHint}</div>
    </>
  );
}

function LegModes({ leg, isConnection }: Pick<LegProps, "leg" | "isConnection">) {
  if (leg.legKind === "walk_transfer") {
    return (
      <span className="mode-badge is-walk">
        <IconVehicle mode="walk" size={13} />
        <span>Walk {formatDurationMinutes(leg.estimatedMinutes)}</span>
      </span>
    );
  }
  const [primaryMode] = leg.vehicleModes;
  if (isConnection && primaryMode) {
    return (
      <span className="mode-badge">
        <IconVehicle mode={primaryMode} size={13} />
        <span>{leg.vehicleModes.map(formatVehicleModeLabel).join(" / ")}</span>
      </span>
    );
  }
  return leg.vehicleModes.map((mode) => (
    <span key={mode} className="mode-badge">
      <IconVehicle mode={mode} size={14} />
      <span>{formatVehicleModeLabel(mode)}</span>
    </span>
  ));
}
