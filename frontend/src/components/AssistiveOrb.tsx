import { useEffect, useMemo, useRef, useState } from "react";
import type { DeviceBridge, MotionSignal } from "../bridge/device_bridge";
import type { TripSubmitInput } from "../api/client";
import type {
  RecordedGpsPoint,
  StopZoneItem,
  TimeBucket,
  TripCondition,
  VehicleMode,
} from "../types";
import {
  formatNearestStopHint,
  type MapPlaceSuggestion,
  searchNearbyMapPlaces,
} from "../api/geocoder";
import { filterRankedStopSuggestions } from "../packs/nigeria_states";
import {
  attachModalLightDismissFallback,
  closeDialogSmoothly,
  syncFieldAriaValidity,
} from "../utils/form_aria_sync";
import { DissolveInput } from "./DissolveInput";
import { IconClose, IconLocate, IconVehicle } from "./Icons";

export interface ShareFareOpenRequest {
  readonly nonce: number;
  readonly origin?: string;
  readonly destination?: string;
  readonly originCoords?: readonly [number, number] | null;
  readonly destinationCoords?: readonly [number, number] | null;
}

interface AssistiveOrbProps {
  readonly bridge: DeviceBridge;
  readonly stops: readonly StopZoneItem[];
  readonly currencySymbol: string;
  readonly currencyCode: string;
  readonly isMotionPulsePaused: boolean;
  readonly openRequest?: ShareFareOpenRequest | null;
  readonly onToggleMotionPause: () => void;
  readonly onSubmitTrip: (payload: TripSubmitInput) => Promise<void>;
}

const FARE_QUICK_AMOUNTS = [200, 300, 400, 500, 1000, 3000] as const;

const VEHICLE_MODES: readonly { slug: VehicleMode; label: string }[] = [
  { slug: "bus", label: "Bus" },
  { slug: "minibus", label: "Mini-bus" },
  { slug: "keke", label: "Keke" },
  { slug: "shared_cab", label: "Drop / Cab" },
  { slug: "okada", label: "Bike (Okada)" },
  { slug: "intercity_sienna", label: "Sienna" },
];

const TRIP_CONDITIONS: readonly { slug: TripCondition; label: string }[] = [
  { slug: "normal", label: "Normal" },
  { slug: "traffic_gridlock", label: "Hold-up (Traffic)" },
  { slug: "rain", label: "Raining" },
  { slug: "fuel_surge", label: "Fuel Hike" },
  { slug: "late_night", label: "Night" },
];

const DRAG_THRESHOLD_PX = 4;
const ORB_SIZE_PX = 58;
const EDGE_MARGIN_PX = 16;

export function AssistiveOrb({
  bridge,
  stops,
  currencySymbol,
  currencyCode,
  isMotionPulsePaused,
  openRequest,
  onToggleMotionPause,
  onSubmitTrip,
}: AssistiveOrbProps) {
  const [position, setPosition] = useState<{ left: number; top: number }>(() => {
    const { vw, vh } = getViewportSize();
    const defaultTopRatio = vw < 960 ? 0.3 : 0.68;
    return clampPosition(vw - ORB_SIZE_PX - EDGE_MARGIN_PX, Math.round(vh * defaultTopRatio));
  });
  const [isMuted, setIsMuted] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isSnapping, setIsSnapping] = useState(false);
  const [motionSignal, setMotionSignal] = useState<MotionSignal>({
    isTransitLikely: false,
    confidence: 0,
    estimatedSpeedMps: null,
    source: "accelerometer",
  });
  const [liveStatusText, setLiveStatusText] = useState("");
  const [isRecordingRide, setIsRecordingRide] = useState(false);
  const [recordedPoints, setRecordedPoints] = useState<RecordedGpsPoint[]>([]);
  const [uploadedGpxXml, setUploadedGpxXml] = useState<string | null>(null);
  const [originLabel, setOriginLabel] = useState("");
  const [destinationLabel, setDestinationLabel] = useState("");
  const [focusedStopField, setFocusedStopField] = useState<"origin" | "destination" | null>(null);
  const [fareInput, setFareInput] = useState("");
  const [vehicleMode, setVehicleMode] = useState<VehicleMode>("bus");
  const [condition, setCondition] = useState<TripCondition>("normal");
  const [driverCallout, setDriverCallout] = useState("");
  const [boardingTip, setBoardingTip] = useState("");
  const [originCoords, setOriginCoords] = useState<readonly [number, number] | null>(null);
  const [destinationCoords, setDestinationCoords] = useState<readonly [number, number] | null>(
    null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isFormShaking, setIsFormShaking] = useState(false);
  const [mapPlaces, setMapPlaces] = useState<readonly MapPlaceSuggestion[]>([]);

  const orbButtonRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const dragStartRef = useRef<{
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
    moved: boolean;
    latestLeft: number;
    latestTop: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);
  const stopRideCleanupRef = useRef<(() => void) | null>(null);
  const releaseWakeLockRef = useRef<(() => Promise<void>) | null>(null);

  const resetIdleTimer = (): void => {
    setIsMuted(false);
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
    }
    idleTimerRef.current = window.setTimeout(() => setIsMuted(true), 5_500);
  };

  useEffect(() => {
    resetIdleTimer();
    const stopWatch = bridge.startMotionWatch((signal) => {
      setMotionSignal(signal);
      if (signal.isTransitLikely) {
        setIsMuted(false);
      }
    });
    const handleResize = (): void => {
      setPosition((current) => snapToEdge(current.left, current.top).coords);
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    window.visualViewport?.addEventListener("resize", handleResize);
    const rootObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => handleResize())
        : null;
    rootObserver?.observe(document.documentElement);
    return () => {
      stopWatch();
      rootObserver?.disconnect();
      window.removeEventListener("resize", handleResize);
      window.visualViewport?.removeEventListener("resize", handleResize);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      stopRideCleanupRef.current?.();
      void releaseWakeLockRef.current?.();
    };
  }, [bridge]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const detachFallback = attachModalLightDismissFallback(dialog);
    const handleClose = (): void => {
      dialog.returnValue = "";
      setSubmitError(null);
    };
    dialog.addEventListener("close", handleClose);
    return () => {
      detachFallback();
      dialog.removeEventListener("close", handleClose);
    };
  }, []);

  // Support opening from top-bar "Share Fare" or empty-route button
  useEffect(() => {
    if (!openRequest) {
      return;
    }
    if (openRequest.origin !== undefined) {
      setOriginLabel(openRequest.origin);
    }
    if (openRequest.destination !== undefined) {
      setDestinationLabel(openRequest.destination);
    }
    setOriginCoords(openRequest.originCoords ?? null);
    setDestinationCoords(openRequest.destinationCoords ?? null);
    setSubmitError(null);
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, [openRequest]);

  const stopSuggestions = useMemo(() => {
    if (!focusedStopField) return [];
    const activeText = focusedStopField === "origin" ? originLabel : destinationLabel;
    return filterRankedStopSuggestions(stops, activeText, 5);
  }, [destinationLabel, focusedStopField, originLabel, stops]);

  useEffect(() => {
    const query = (focusedStopField === "origin" ? originLabel : destinationLabel).trim();
    if (!focusedStopField || !navigator.onLine || query.length < 3 || stopSuggestions.length >= 3) {
      setMapPlaces([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchNearbyMapPlaces(query, stops, controller.signal)
        .then((places) => {
          if (!controller.signal.aborted) setMapPlaces(places);
        })
        .catch(() => undefined);
    }, 280);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [destinationLabel, focusedStopField, originLabel, stopSuggestions.length, stops]);

  const triggerFormShake = (): void => {
    setIsFormShaking(false);
    window.requestAnimationFrame(() => {
      setIsFormShaking(true);
      window.setTimeout(() => setIsFormShaking(false), 430);
    });
  };

  const announcePosition = (description: string): void => {
    setLiveStatusText(`Quick fare button ${description}`);
    window.setTimeout(() => setLiveStatusText(""), 1_200);
  };

  const openTransitDialog = (): void => {
    resetIdleTimer();
    setSubmitError(null);
    void bridge.requestMotionPermission?.();
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  };

  const handlePointerDown = (pointerEvent: React.PointerEvent<HTMLButtonElement>): void => {
    if (pointerEvent.button !== 0) {
      return;
    }
    resetIdleTimer();
    suppressClickRef.current = false;
    const button = orbButtonRef.current;
    if (!button) {
      return;
    }
    const rect = button.getBoundingClientRect();
    dragStartRef.current = {
      startX: pointerEvent.clientX,
      startY: pointerEvent.clientY,
      offsetX: pointerEvent.clientX - rect.left,
      offsetY: pointerEvent.clientY - rect.top,
      moved: false,
      latestLeft: position.left,
      latestTop: position.top,
    };
    button.setPointerCapture(pointerEvent.pointerId);
  };

  const handlePointerMove = (pointerEvent: React.PointerEvent<HTMLButtonElement>): void => {
    const button = orbButtonRef.current;
    const dragInfo = dragStartRef.current;
    if (!button || !dragInfo || !button.hasPointerCapture(pointerEvent.pointerId)) {
      return;
    }
    const deltaX = pointerEvent.clientX - dragInfo.startX;
    const deltaY = pointerEvent.clientY - dragInfo.startY;
    if (!dragInfo.moved && Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) {
      return;
    }
    dragInfo.moved = true;
    setIsDragging(true);
    const clamped = clampPosition(
      pointerEvent.clientX - dragInfo.offsetX,
      pointerEvent.clientY - dragInfo.offsetY,
    );
    dragInfo.latestLeft = clamped.left;
    dragInfo.latestTop = clamped.top;
    setPosition(clamped);
  };

  const handlePointerUp = (pointerEvent: React.PointerEvent<HTMLButtonElement>): void => {
    const dragInfo = dragStartRef.current;
    dragStartRef.current = null;
    setIsDragging(false);
    if (orbButtonRef.current?.hasPointerCapture(pointerEvent.pointerId)) {
      orbButtonRef.current.releasePointerCapture(pointerEvent.pointerId);
    }
    if (!dragInfo) {
      return;
    }
    if (!dragInfo.moved) {
      // Dialog opens from the click event (below) so the touch's trailing
      // click can't land on the freshly-opened modal backdrop and dismiss it.
      return;
    }
    suppressClickRef.current = true;
    const snapped = snapToEdge(dragInfo.latestLeft, dragInfo.latestTop);
    setIsSnapping(true);
    setPosition(snapped.coords);
    window.setTimeout(() => setIsSnapping(false), 360);
    announcePosition(snapped.edgeLabel);
  };

  const handleKeyDown = (keyEvent: React.KeyboardEvent<HTMLButtonElement>): void => {
    const stepPx = 20;
    if (keyEvent.key === "ArrowLeft") {
      keyEvent.preventDefault();
      setIsSnapping(false);
      setPosition((curr) => clampPosition(curr.left - stepPx, curr.top));
      announcePosition("moved left");
    } else if (keyEvent.key === "ArrowRight") {
      keyEvent.preventDefault();
      setIsSnapping(false);
      setPosition((curr) => clampPosition(curr.left + stepPx, curr.top));
      announcePosition("moved right");
    } else if (keyEvent.key === "ArrowUp") {
      keyEvent.preventDefault();
      setIsSnapping(false);
      setPosition((curr) => clampPosition(curr.left, curr.top - stepPx));
      announcePosition("moved up");
    } else if (keyEvent.key === "ArrowDown") {
      keyEvent.preventDefault();
      setIsSnapping(false);
      setPosition((curr) => clampPosition(curr.left, curr.top + stepPx));
      announcePosition("moved down");
    }
  };

  const startForegroundRecording = async (): Promise<void> => {
    setSubmitError(null);
    setRecordedPoints([]);
    setIsRecordingRide(true);
    releaseWakeLockRef.current = await bridge.acquireWakeLock();
    stopRideCleanupRef.current = bridge.startLocationStream(
      (fix) => {
        setRecordedPoints((current) => [
          ...current,
          {
            latitude: fix.latitude,
            longitude: fix.longitude,
            recorded_at: new Date(fix.timestampMs).toISOString(),
            accuracy_meters: fix.accuracyMeters,
            speed_mps: fix.speedMps,
          },
        ]);
      },
      (failureMessage) => {
        setSubmitError(failureMessage);
        void stopForegroundRecording();
      },
    );
  };

  const stopForegroundRecording = async (): Promise<void> => {
    stopRideCleanupRef.current?.();
    stopRideCleanupRef.current = null;
    await releaseWakeLockRef.current?.();
    releaseWakeLockRef.current = null;
    setIsRecordingRide(false);
  };

  const handleGpxUpload = async (fileEvent: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = fileEvent.target.files?.[0];
    if (!file) {
      return;
    }
    const textContent = await file.text();
    setUploadedGpxXml(textContent);
  };

  const handleTripSubmit = async (submitEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    submitEvent.preventDefault();
    setSubmitError(null);
    const formElement = submitEvent.currentTarget;
    if (!formElement.checkValidity()) {
      formElement.querySelectorAll<HTMLInputElement>("input").forEach(syncFieldAriaValidity);
      triggerFormShake();
      formElement.reportValidity();
      return;
    }
    const parsedFare = Math.round(Number(fareInput));
    if (!Number.isFinite(parsedFare) || parsedFare < 50 || parsedFare > 250_000) {
      setSubmitError(`Enter a fare between ${currencySymbol}50 and ${currencySymbol}250,000.`);
      triggerFormShake();
      return;
    }
    setIsSubmitting(true);
    try {
      await stopForegroundRecording();
      await onSubmitTrip({
        origin_label: originLabel.trim(),
        destination_label: destinationLabel.trim(),
        vehicle_mode: vehicleMode,
        fare_amount: parsedFare,
        currency_code: currencyCode,
        time_bucket: inferTimeBucket(),
        condition,
        driver_callout: driverCallout.trim() || undefined,
        boarding_tip: boardingTip.trim() || undefined,
        origin_longitude: originCoords ? originCoords[0] : undefined,
        origin_latitude: originCoords ? originCoords[1] : undefined,
        destination_longitude: destinationCoords ? destinationCoords[0] : undefined,
        destination_latitude: destinationCoords ? destinationCoords[1] : undefined,
        trace_points: recordedPoints.length >= 2 ? recordedPoints : undefined,
        gpx_xml: uploadedGpxXml ?? undefined,
      });
      setOriginLabel("");
      setDestinationLabel("");
      setFareInput("");
      setDriverCallout("");
      setBoardingTip("");
      setOriginCoords(null);
      setDestinationCoords(null);
      setRecordedPoints([]);
      setUploadedGpxXml(null);
      await closeDialogSmoothly(dialogRef.current, "submitted");
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Could not save fare right now. Please try again.",
      );
      triggerFormShake();
    } finally {
      setIsSubmitting(false);
    }
  };

  const isPulsing = motionSignal.isTransitLikely && !isMotionPulsePaused;
  const isDockRight =
    typeof window !== "undefined"
      ? position.left + ORB_SIZE_PX / 2 >= getViewportSize().vw / 2
      : true;

  return (
    <>
      <div className="visually-hidden" aria-live="polite">
        {liveStatusText}
      </div>

      <div
        className={[
          "assistive-orb-shell",
          isDockRight ? "is-dock-right" : "",
          isSnapping && !isDragging ? "is-snapping" : "",
          isMuted && !isPulsing ? "is-muted" : "",
          isPulsing ? "is-pulsing" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ transform: `translate3d(${position.left}px, ${position.top}px, 0)` }}
        data-testid="assistive-orb-shell"
      >
        <button
          ref={orbButtonRef}
          type="button"
          className={`assistive-orb-button ${isDragging ? "dragging" : ""} ${isPulsing ? "is-motion" : ""}`}
          aria-label="Share a fare. Drag or use arrow keys to move this button."
          data-testid="assistive-orb-button"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onClick={() => {
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            openTransitDialog();
          }}
          onLostPointerCapture={() => setIsDragging(false)}
          onKeyDown={handleKeyDown}
          onFocus={resetIdleTimer}
        >
          <span className="assistive-orb-sonar" aria-hidden="true" />
          <span className="orb-ring-outer" aria-hidden="true">
            <span className="orb-ring-mid">
              <span className="orb-ring-core" />
            </span>
          </span>
        </button>

        {isPulsing ? (
          <div className="orb-motion-callout">
            <span>On a ride?</span>
            <button
              type="button"
              className="btn"
              style={{
                minBlockSize: "26px",
                padding: "0.14rem 0.52rem",
                borderRadius: "999px",
                fontSize: "0.72rem",
              }}
              onClick={onToggleMotionPause}
              aria-label="Mute motion reminder"
              data-testid="pause-orb-pulse"
            >
              Mute
            </button>
          </div>
        ) : null}
      </div>

      <dialog
        ref={dialogRef}
        id="transit-log-dialog"
        aria-labelledby="transit-log-title"
        closedby="any"
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "0.65rem",
            marginBottom: "0.35rem",
          }}
        >
          <h2 id="transit-log-title" style={{ fontSize: "1.18rem" }}>
            {motionSignal.isTransitLikely ? "On a Ride? Share Your Fare" : "Share a Route & Fare"}
          </h2>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Close fare dialog"
            onClick={() => void closeDialogSmoothly(dialogRef.current, "cancel")}
          >
            <IconClose size={18} />
          </button>
        </div>

        <p className="field-hint" style={{ marginTop: 0, marginBottom: "0.85rem" }}>
          Help other commuters know what this route costs today. No account needed.
        </p>

        {submitError ? (
          <div
            role="alert"
            className={isFormShaking ? "is-shaking" : ""}
            style={{
              padding: "0.7rem 0.85rem",
              marginBottom: "0.95rem",
              borderRadius: "var(--radius-sm)",
              background: "var(--accent-coral-soft)",
              border: "1px solid var(--accent-coral)",
              color: "var(--accent-coral)",
              fontSize: "0.83rem",
              fontWeight: 600,
            }}
          >
            {submitError}
          </div>
        ) : null}

        <form
          className={isFormShaking ? "is-shaking" : ""}
          onSubmit={(submitEvent) => void handleTripSubmit(submitEvent)}
          noValidate
        >
          <div className="field" style={{ position: "relative" }}>
            <label htmlFor="trip-origin">From</label>
            <DissolveInput
              id="trip-origin"
              clearLabel="Clear starting stop"
              autoComplete="off"
              required
              minLength={2}
              value={originLabel}
              onFocus={() => setFocusedStopField("origin")}
              onBlur={(blurEvent) => {
                syncFieldAriaValidity(blurEvent.currentTarget);
                window.setTimeout(
                  () => setFocusedStopField((curr) => (curr === "origin" ? null : curr)),
                  150,
                );
              }}
              onValueChange={(nextText) => {
                setOriginLabel(nextText);
                setOriginCoords(null);
              }}
              aria-invalid="false"
              data-error="trip-origin-error"
              placeholder="e.g. Oshodi, Berger Abuja, Rumuokoro, or Sabon Gari"
              autoFocus
            />
            <div id="trip-origin-error" className="error-msg">
              Please enter where the ride started.
            </div>
            {focusedStopField === "origin" && (stopSuggestions.length > 0 || mapPlaces.length > 0) ? (
              <div className="suggestions-menu is-floating" role="listbox" aria-label="From suggestions">
                {stopSuggestions.length > 0 ? (
                  <div className="suggestion-section-label">
                    {originLabel.trim() ? "Matching stops" : "Popular stops"}
                  </div>
                ) : null}
                {stopSuggestions.map((stop) => (
                  <button
                    key={stop.slug}
                    type="button"
                    className="suggestion-option"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setOriginLabel(stop.name);
                      setOriginCoords([stop.longitude, stop.latitude]);
                      setFocusedStopField(null);
                    }}
                  >
                    <span className="suggestion-primary">{stop.name}</span>
                    <span className="suggestion-zone">{stop.zone_name}</span>
                  </button>
                ))}
                {mapPlaces.length > 0 ? (
                  <div className="suggestion-section-label">Map places near stops</div>
                ) : null}
                {mapPlaces.map((place) => (
                  <button
                    key={place.id}
                    type="button"
                    className="suggestion-option"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setOriginLabel(
                        place.distanceToStopMeters < 220 ? place.nearestStop.name : place.label,
                      );
                      setOriginCoords([place.longitude, place.latitude]);
                      setFocusedStopField(null);
                    }}
                  >
                    <span className="suggestion-primary-with-icon">
                      <IconLocate size={13} className="suggestion-place-icon" />
                      <span className="suggestion-primary">{place.label}</span>
                    </span>
                    <span className="suggestion-zone">{formatNearestStopHint(place)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="field" style={{ position: "relative" }}>
            <label htmlFor="trip-destination">To</label>
            <DissolveInput
              id="trip-destination"
              clearLabel="Clear destination stop"
              autoComplete="off"
              required
              minLength={2}
              value={destinationLabel}
              onFocus={() => setFocusedStopField("destination")}
              onBlur={(blurEvent) => {
                syncFieldAriaValidity(blurEvent.currentTarget);
                window.setTimeout(
                  () => setFocusedStopField((curr) => (curr === "destination" ? null : curr)),
                  150,
                );
              }}
              onValueChange={(nextText) => {
                setDestinationLabel(nextText);
                setDestinationCoords(null);
              }}
              aria-invalid="false"
              data-error="trip-dest-error"
              placeholder="e.g. Lekki, Gwagwalada, Waterlines, or Umudike"
            />
            <div id="trip-dest-error" className="error-msg">
              Please enter where the ride ended.
            </div>
            {focusedStopField === "destination" && (stopSuggestions.length > 0 || mapPlaces.length > 0) ? (
              <div className="suggestions-menu is-floating" role="listbox" aria-label="To suggestions">
                {stopSuggestions.length > 0 ? (
                  <div className="suggestion-section-label">
                    {destinationLabel.trim() ? "Matching stops" : "Popular stops"}
                  </div>
                ) : null}
                {stopSuggestions.map((stop) => (
                  <button
                    key={stop.slug}
                    type="button"
                    className="suggestion-option"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setDestinationLabel(stop.name);
                      setDestinationCoords([stop.longitude, stop.latitude]);
                      setFocusedStopField(null);
                    }}
                  >
                    <span className="suggestion-primary">{stop.name}</span>
                    <span className="suggestion-zone">{stop.zone_name}</span>
                  </button>
                ))}
                {mapPlaces.length > 0 ? (
                  <div className="suggestion-section-label">Map places near stops</div>
                ) : null}
                {mapPlaces.map((place) => (
                  <button
                    key={place.id}
                    type="button"
                    className="suggestion-option"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setDestinationLabel(
                        place.distanceToStopMeters < 220 ? place.nearestStop.name : place.label,
                      );
                      setDestinationCoords([place.longitude, place.latitude]);
                      setFocusedStopField(null);
                    }}
                  >
                    <span className="suggestion-primary-with-icon">
                      <IconLocate size={13} className="suggestion-place-icon" />
                      <span className="suggestion-primary">{place.label}</span>
                    </span>
                    <span className="suggestion-zone">{formatNearestStopHint(place)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="field">
            <label htmlFor="trip-fare">Fare Paid ({currencySymbol})</label>
            <div className="chip-row tabular-nums" style={{ marginBottom: "0.35rem" }}>
              {FARE_QUICK_AMOUNTS.map((amt) => (
                <button
                  key={amt}
                  type="button"
                  className="chip"
                  aria-pressed={fareInput === String(amt)}
                  onClick={() => setFareInput(String(amt))}
                >
                  {currencySymbol}
                  {amt}
                </button>
              ))}
            </div>
            <DissolveInput
              id="trip-fare"
              clearLabel="Clear fare amount"
              className="tabular-nums"
              type="number"
              inputMode="numeric"
              min={50}
              max={250000}
              step={1}
              required
              value={fareInput}
              onValueChange={setFareInput}
              onBlur={(blurEvent) => syncFieldAriaValidity(blurEvent.currentTarget)}
              aria-invalid="false"
              data-error="trip-fare-error"
              placeholder="Or type exact amount e.g. 350"
            />
            <div id="trip-fare-error" className="error-msg">
              Enter a fare between {currencySymbol}50 and {currencySymbol}250,000.
            </div>
          </div>

          <div className="field">
            <label>Vehicle</label>
            <div className="chip-row" role="group" aria-label="Vehicle">
              {VEHICLE_MODES.map((mode) => (
                <button
                  key={mode.slug}
                  type="button"
                  className="chip"
                  aria-pressed={vehicleMode === mode.slug}
                  onClick={() => setVehicleMode(mode.slug)}
                >
                  <IconVehicle mode={mode.slug} size={14} />
                  <span>{mode.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label>Traffic / Weather</label>
            <div className="chip-row" role="group" aria-label="Traffic and weather">
              {TRIP_CONDITIONS.map((item) => (
                <button
                  key={item.slug}
                  type="button"
                  className="chip"
                  aria-pressed={condition === item.slug}
                  onClick={() => setCondition(item.slug)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label htmlFor="trip-callout">What to tell driver (optional)</label>
            <DissolveInput
              id="trip-callout"
              clearLabel="Clear driver callout"
              maxLength={128}
              value={driverCallout}
              onValueChange={setDriverCallout}
              placeholder="e.g. Drop at Berger underbridge"
            />
          </div>

          <div className="field">
            <label htmlFor="trip-tip">Where to board (optional)</label>
            <DissolveInput
              id="trip-tip"
              clearLabel="Clear boarding tip"
              maxLength={200}
              value={boardingTip}
              onValueChange={setBoardingTip}
              placeholder="e.g. Under the flyover by the keke bay"
            />
          </div>

          <details className="optional-drawer" open={isRecordingRide || Boolean(uploadedGpxXml)}>
            <summary>Record route on GPS or attach .gpx (optional)</summary>
            {isRecordingRide ? (
              <div className="oled-recorder-box" style={{ marginBottom: 0 }} data-testid="oled-recording-banner">
                <div style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
                  <span className="telemetry-dot is-live" style={{ color: "var(--accent-emerald)" }} />
                  <strong style={{ fontSize: "0.86rem" }}>Recording route on GPS...</strong>
                </div>
                <p
                  className="tabular-nums"
                  style={{ margin: "0.3rem 0 0.6rem", fontSize: "0.8rem", color: "#94a3b8" }}
                >
                  {recordedPoints.length} points saved. Start and end points near your home are
                  trimmed automatically for privacy.
                </p>
                <button
                  type="button"
                  className="btn btn-signal"
                  onClick={() => void stopForegroundRecording()}
                >
                  Stop GPS Recording
                </button>
              </div>
            ) : (
              <div className="chip-row">
                <button
                  type="button"
                  className="btn"
                  onClick={() => void startForegroundRecording()}
                >
                  Record GPS While Riding
                </button>
                <label className="btn" style={{ cursor: "pointer" }}>
                  <span>Upload .gpx File</span>
                  <input
                    type="file"
                    accept=".gpx,application/gpx+xml,text/xml"
                    className="visually-hidden"
                    onChange={(fileEvent) => void handleGpxUpload(fileEvent)}
                  />
                </label>
                {uploadedGpxXml ? <span className="suggestion-zone">GPX Attached</span> : null}
              </div>
            )}
          </details>

          <div className="chip-row" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn"
              onClick={() => void closeDialogSmoothly(dialogRef.current, "cancel")}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
              {isSubmitting ? "Saving..." : "Save Route & Fare"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}

function getViewportSize(): { vw: number; vh: number } {
  if (typeof window === "undefined") {
    return { vw: 1280, vh: 720 };
  }
  const layoutW = document.documentElement.clientWidth || window.innerWidth;
  const layoutH = document.documentElement.clientHeight || window.innerHeight;
  const vw = Math.round(
    window.visualViewport?.width ? Math.min(layoutW, window.visualViewport.width) : layoutW,
  );
  const vh = Math.round(
    window.visualViewport?.height ? Math.min(layoutH, window.visualViewport.height) : layoutH,
  );
  return { vw: Math.max(280, vw), vh: Math.max(320, vh) };
}

function clampPosition(leftPx: number, topPx: number): { left: number; top: number } {
  const { vw, vh } = getViewportSize();
  const margin = vw < 400 ? 10 : EDGE_MARGIN_PX;
  const orbSize = vw < 400 ? 50 : ORB_SIZE_PX;
  const minTop = vw < 960 ? 96 : 74;
  const bottomReserve = vw < 960 ? 78 : 20;
  const maxLeft = Math.max(margin, vw - orbSize - margin);
  const maxTop = Math.max(minTop, vh - orbSize - bottomReserve);
  return {
    left: Math.round(Math.max(margin, Math.min(leftPx, maxLeft))),
    top: Math.round(Math.max(minTop, Math.min(topPx, maxTop))),
  };
}

function snapToEdge(
  leftPx: number,
  topPx: number,
): { coords: { left: number; top: number }; edgeLabel: string } {
  const { vw } = getViewportSize();
  const margin = vw < 400 ? 10 : EDGE_MARGIN_PX;
  const orbSize = vw < 400 ? 50 : ORB_SIZE_PX;
  const midpoint = vw / 2;
  const dockLeft = leftPx + orbSize / 2 < midpoint;
  const targetLeft = dockLeft ? margin : vw - orbSize - margin;
  return {
    coords: clampPosition(targetLeft, topPx),
    edgeLabel: dockLeft ? "docked left" : "docked right",
  };
}

function inferTimeBucket(): TimeBucket {
  const hour = new Date().getHours();
  if (hour < 6) return "early_morning";
  if (hour < 10) return "morning_peak";
  if (hour < 16) return "midday";
  if (hour < 21) return "evening_peak";
  return "late_night";
}
