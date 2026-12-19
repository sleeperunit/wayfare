import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useFarePrompts } from "./useFarePrompts";
import { usePreferences } from "./usePreferences";
import { useOfflineOutbox } from "./useOfflineOutbox";
import {
  askLiveFareQuestion,
  ensureRegisteredIdentity,
  fetchMyLatestQuestion,
  fetchQuestionStatus,
  fetchRecentAreaRouteUpdates,
  replyToOpenQuestion,
  submitSurveyAnswerOrQueue,
  submitTracedRouteEdit,
  submitTripOrQueueOffline,
  type RouteTraceEditResult,
  type SurveyAnswerInput,
  type TripSubmitInput,
} from "./api/client";
import { getOrCreateAnonymousIdentity } from "./storage/anonymous_identity";
import { NIGERIA_STATES } from "./packs/nigeria_states";
import { isDirectedRoad, snapWaypointsToStreets } from "./api/road_snapper";
import { triggerSimulatedMotion, WebDeviceBridge } from "./bridge/web_device_bridge";
import { AskTfareView } from "./components/AskTfareView";
import { AssistiveOrb, type ShareFareOpenRequest } from "./components/AssistiveOrb";
import { ConfettiPop } from "./components/ConfettiPop";
import {
  IconArrowRight,
  IconBrandMark,
  IconGitHub,
  IconMoon,
  IconSliders,
  IconSun,
} from "./components/Icons";
import { MicroSurveyDialog } from "./components/MicroSurveyDialog";
import { GITHUB_REPO_URL, OpenSourceCard } from "./components/OpenSourceCard";
import { PreferencesPanel } from "./components/PreferencesPanel";
import { ToastRegion } from "./components/ToastRegion";
import { type TracedRouteSavePayload, TransitMap } from "./components/TransitMap";
import {
  haversineDistanceMeters,
  polylineDistanceMeters,
  resolveStopMatches,
  stitchRoadCoordinatesBetweenStops,
} from "./domain/offline_router";
import { applyFareSummary, isCommunityCustomStop } from "./domain/pack_merge";
import { distinctTracePoints } from "./domain/route_trace";
import { useCityPacks } from "./useCityPacks";
import { loadCachedPacks, loadUserPreferences } from "./storage/offline_store";
import type {
  CompiledCityPack,
  CorridorItem,
  FareSummaryView,
  LiveQuestionState,
  RouteLegOption,
  StopZoneItem,
  ToastNotice,
} from "./types";
import { useRouteSearch } from "./useRouteSearch";

type DockSizeState = "minimized" | "default" | "expanded";

const MINIMIZED_SHEET_PX = 58;
const DOCK_HEIGHT_BY_STATE: Record<DockSizeState, string> = {
  minimized: `calc(${MINIMIZED_SHEET_PX}px + env(safe-area-inset-bottom, 0px))`,
  default: "50dvh",
  expanded: "min(82dvh, calc(100dvh - 4.35rem))",
};
const THEME_STORAGE_KEY = "wayfare-ui-theme";
const SEEN_ROUTE_UPDATES_KEY = "wayfare-seen-route-updates";
const ACTIVE_QUESTION_ID_KEY = "wayfare-active-question-id";
const ACTIVE_QUESTION_STATE_KEY = "wayfare-active-question-state";
const OWN_QUESTION_ID_KEY = "wayfare-own-question-id";

function loadPersistedQuestionState(): LiveQuestionState | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_QUESTION_STATE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<LiveQuestionState>;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.question_id === "string" &&
      typeof parsed.origin_label === "string" &&
      typeof parsed.destination_label === "string"
    ) {
      return parsed as LiveQuestionState;
    }
    return null;
  } catch {
    return null;
  }
}

function savePersistedQuestionState(question: LiveQuestionState | null): void {
  try {
    if (!question) {
      window.localStorage.removeItem(ACTIVE_QUESTION_STATE_KEY);
      window.localStorage.removeItem(ACTIVE_QUESTION_ID_KEY);
      return;
    }
    window.localStorage.setItem(ACTIVE_QUESTION_ID_KEY, question.question_id);
    window.localStorage.setItem(ACTIVE_QUESTION_STATE_KEY, JSON.stringify(question));
  } catch {
    // Ignore storage quota errors
  }
}

export function App() {
  const bridge = useMemo(() => new WebDeviceBridge(), []);
  const celebratedAnswersRef = useRef<Map<string, number>>(new Map());

  // Default to warm Cream light theme ("light") unless user saved "dark"
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "dark" ? "dark" : "light";
  });
  const [dockState, setDockState] = useState<DockSizeState>("default");
  const [dragSheetHeightPx, setDragSheetHeightPx] = useState<number | null>(null);
  const dockRef = useRef<HTMLElement | null>(null);
  const dockDragRef = useRef<{
    pointerId: number;
    startY: number;
    startHeightPx: number;
    startTimeMs: number;
    lastY: number;
    moved: boolean;
    isMobileSheet: boolean;
  } | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() => navigator.onLine);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [liveQuestion, setLiveQuestion] = useState<LiveQuestionState | null>(() =>
    loadPersistedQuestionState(),
  );
  const [isAskingLive, setIsAskingLive] = useState(false);
  const [shareOpenRequest, setShareOpenRequest] = useState<ShareFareOpenRequest | null>(null);

  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [confettiBurstKey, setConfettiBurstKey] = useState(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  const pushToast = useCallback((message: string) => {
    const id = crypto.randomUUID();
    setToasts((current) => [...current.slice(-3), { id, message }]);
  }, []);

  const {
    preferences, handleUpdatePreferences, handleTogglePush, isPushBusy,
    initializePreferences, isInitialized,
  } = usePreferences(bridge, isOnline, pushToast);
  const { allPacks, initializePacks, updatePacks, refreshPacks } = useCityPacks(pushToast);
  const outbox = useOfflineOutbox(isInitialized, isOnline, pushToast);
  const { firstPendingPrompt, activeSurvey, setActiveSurvey, dismissPrompt } = useFarePrompts(
    isInitialized && !preferences.isSurveysPaused,
    isOnline,
  );

  const dismissToast = useCallback((toastId: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== toastId));
  }, []);

  const clearAllToasts = useCallback(() => {
    setToasts([]);
  }, []);

  const maybeCelebrateQuestionAnswer = useCallback((question: LiveQuestionState) => {
    const answerCount =
      question.received_response_count || (question.analysis?.sample_count ?? 0);
    if (answerCount <= 0 && !question.analysis) {
      return;
    }
    const prevCount = celebratedAnswersRef.current.get(question.question_id) ?? 0;
    if (answerCount > prevCount || (prevCount === 0 && Boolean(question.analysis))) {
      celebratedAnswersRef.current.set(question.question_id, Math.max(1, answerCount));
      setConfettiBurstKey((curr) => curr + 1);
    }
  }, []);

  const visibleStops = useMemo(() => {
    const bySlug = new Map<string, CompiledCityPack["stops"][number]>();
    for (const pack of allPacks) {
      for (const stop of pack.stops) {
        const existing = bySlug.get(stop.slug);
        if (!existing) {
          bySlug.set(stop.slug, { ...stop, pack_id: pack.pack_id });
        } else {
          const mergedAliases = Array.from(new Set([...existing.aliases, ...stop.aliases]));
          bySlug.set(stop.slug, { ...existing, aliases: mergedAliases });
        }
      }
    }
    return Array.from(bySlug.values());
  }, [allPacks]);

  const activeCurrencySymbol = allPacks[0]?.currency_symbol ?? "₦";
  const activeCurrencyCode = allPacks[0]?.currency_code ?? "NGN";

  const [regionCode, setRegionCode] = useState("active");
  const region = NIGERIA_STATES.find((state) => state.code === regionCode);
  const search = useRouteSearch(allPacks, visibleStops, region);
  const { originQuery, destinationQuery, originPin, destinationPin } = search.route;
  const activeItinerary = search.itinerary;

  const announceUnseenAreaUpdates = useCallback(
    async (zoneSlugs: readonly string[]) => {
      if (!navigator.onLine || zoneSlugs.length === 0) return;
      const updates = await fetchRecentAreaRouteUpdates(zoneSlugs);
      if (updates.length === 0) return;
      let seenSet: Set<string>;
      try {
        const raw = window.sessionStorage.getItem(SEEN_ROUTE_UPDATES_KEY);
        seenSet = new Set(raw ? (JSON.parse(raw) as string[]) : []);
      } catch {
        seenSet = new Set();
      }
      let addedNew = false;
      for (const notice of updates) {
        const key = `${notice.corridor_slug}:${notice.updated_at}`;
        if (!seenSet.has(key)) {
          seenSet.add(key);
          addedNew = true;
          pushToast(
            `Route updated nearby: ${notice.origin_name} to ${notice.destination_name} path refined.`,
          );
        }
      }
      if (addedNew) {
        try {
          window.sessionStorage.setItem(
            SEEN_ROUTE_UPDATES_KEY,
            JSON.stringify(Array.from(seenSet).slice(-30)),
          );
        } catch {
          // Ignore storage quota errors
        }
      }
    },
    [pushToast],
  );

  useEffect(() => {
    let isCancelled = false;
    const restoreSavedLiveQuestion = async (): Promise<void> => {
      if (window.location.pathname.startsWith("/questions/")) {
        return;
      }
      let restored: LiveQuestionState | null = null;
      try {
        const savedId = window.localStorage.getItem(ACTIVE_QUESTION_ID_KEY);
        if (savedId) {
          restored = await fetchQuestionStatus(savedId);
        }
      } catch {
        restored = null;
      }
      if (!restored) {
        restored = await fetchMyLatestQuestion();
      }
      if (!isCancelled && restored) {
        setLiveQuestion(restored);
        savePersistedQuestionState(restored);
        maybeCelebrateQuestionAnswer(restored);
      }
    };

    const bootstrapOfflineState = async (): Promise<void> => {
      const [storedPrefs, cachedPacks, localIdentity] = await Promise.all([
        loadUserPreferences(),
        loadCachedPacks(),
        getOrCreateAnonymousIdentity().catch(() => null),
      ]);
      if (isCancelled) return;
      if (localIdentity?.deviceId) {
        setCurrentDeviceId(localIdentity.deviceId);
      }
      initializePreferences(storedPrefs);

      await initializePacks(cachedPacks);
      if (isCancelled) return;

      if (navigator.onLine) {
        try {
          const registeredIdentity = await ensureRegisteredIdentity();
          if (!isCancelled && registeredIdentity.deviceId) {
            setCurrentDeviceId(registeredIdentity.deviceId);
          }
        } catch {
          // Keep offline identity active
        }

        await refreshPacks().catch(() => false);
        if (isCancelled) return;
        handleQuestionLink();
        await restoreSavedLiveQuestion();
        await announceUnseenAreaUpdates(storedPrefs.commuteZoneSlugs);
      }
    };

    const handleQuestionLink = (): void => {
      const pathName = window.location.pathname;
      if (pathName.startsWith("/questions/")) {
        const questionId = pathName.replace("/questions/", "").trim();
        if (questionId) {
          void fetchQuestionStatus(questionId)
            .then((statusPayload) => {
              setLiveQuestion(statusPayload);
              maybeCelebrateQuestionAnswer(statusPayload);
            })
            .catch(() => undefined);
        }
      }
    };

    void bootstrapOfflineState();
    return () => {
      isCancelled = true;
    };
  }, [
    announceUnseenAreaUpdates,
    initializePreferences,
    initializePacks,
    refreshPacks,
    maybeCelebrateQuestionAnswer,
  ]);

  useEffect(() => {
    const handleOnline = (): void => {
      setIsOnline(true);
    };
    const handleOffline = (): void => {
      setIsOnline(false);
      pushToast("You are offline. Saved routes and fares still work.");
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [pushToast]);

  const applyLocalTripToPacks = useCallback(
    (
      currentPacks: readonly CompiledCityPack[],
      payload: TripSubmitInput,
      customStops?: {
        readonly origin?: StopZoneItem;
        readonly destination?: StopZoneItem;
        readonly snappedCoords?: readonly (readonly [number, number])[];
      },
    ): CompiledCityPack[] => {
      const origStop =
        customStops?.origin ?? resolveStopMatches(visibleStops, payload.origin_label, 1)[0];
      const destStop =
        customStops?.destination ??
        resolveStopMatches(visibleStops, payload.destination_label, 1)[0];
      if (!origStop || !destStop || origStop.slug === destStop.slug) {
        return [...currentPacks];
      }
      const riversAbiaPacks = new Set([
        "ng-rivers-ph",
        "ng-abia-umuahia",
        "ng-rivers-abia-corridor",
      ]);
      const targetPackId =
        origStop.pack_id && origStop.pack_id === destStop.pack_id
          ? origStop.pack_id
          : origStop.pack_id &&
              destStop.pack_id &&
              riversAbiaPacks.has(origStop.pack_id) &&
              riversAbiaPacks.has(destStop.pack_id)
            ? "ng-rivers-abia-corridor"
            : currentPacks.some((pack) => pack.pack_id === "ng-nationwide")
              ? "ng-nationwide"
              : "ng-rivers-abia-corridor";

      let matchedExisting = false;
      const updated = currentPacks.map((pack) => {
        const nextCorridors = pack.corridors.map((corr) => {
          if (corr.origin_slug === origStop.slug && corr.destination_slug === destStop.slug) {
            matchedExisting = true;
            const nextModes = corr.vehicle_modes.includes(payload.vehicle_mode)
              ? corr.vehicle_modes
              : [...corr.vehicle_modes, payload.vehicle_mode];
            const prevPriced = corr.peak_fare_max > 0;
            const nextMin =
              prevPriced && corr.off_peak_fare_min > 0
                ? Math.min(corr.off_peak_fare_min, payload.fare_amount)
                : payload.fare_amount;
            const nextMax = prevPriced
              ? Math.max(corr.peak_fare_max, payload.fare_amount)
              : payload.fare_amount;
            const nextMid = prevPriced && corr.off_peak_fare_max > 0
              ? Math.round((corr.off_peak_fare_max + payload.fare_amount) / 2)
              : payload.fare_amount;
            const nextCallout = payload.driver_callout?.trim() || corr.callout_label;
            return {
              ...corr,
              callout_label: nextCallout,
              vehicle_modes: nextModes,
              off_peak_fare_min: nextMin,
              off_peak_fare_max: Math.max(nextMin, nextMid),
              peak_fare_min: Math.max(nextMin, nextMid),
              peak_fare_max: Math.max(nextMax, nextMid),
              verification_status:
                corr.verification_status === "community_traced"
                  ? "community_traced"
                  : "crowdsourced",
            };
          }
          return corr;
        });
        return { ...pack, corridors: nextCorridors };
      });

      if (matchedExisting) {
        return updated;
      }

      const stitchedCoords =
        customStops?.snappedCoords && customStops.snappedCoords.length >= 2
          ? customStops.snappedCoords
          : stitchRoadCoordinatesBetweenStops(currentPacks, origStop.slug, destStop.slug);
      const roadCoords: readonly (readonly [number, number])[] =
        stitchedCoords.length >= 2
          ? stitchedCoords
          : [
              [origStop.longitude, origStop.latitude],
              [destStop.longitude, destStop.latitude],
            ];
      const roadMeters =
        roadCoords.length >= 2
          ? polylineDistanceMeters(roadCoords)
          : haversineDistanceMeters(
              origStop.latitude,
              origStop.longitude,
              destStop.latitude,
              destStop.longitude,
            );
      const distKm = Math.max(1, roadMeters / 1000);
      const rawMins = distKm <= 18 ? distKm * 2.2 : 12 + distKm * 1.05;
      const estMins = Math.max(6, Math.min(960, Math.round(rawMins)));
      const newCorridor: CorridorItem = {
        slug: `local-${origStop.slug}-to-${destStop.slug}`,
        origin_slug: origStop.slug,
        destination_slug: destStop.slug,
        callout_label: payload.driver_callout?.trim() || "",
        vehicle_modes: [payload.vehicle_mode],
        coordinates: roadCoords,
        off_peak_fare_min: payload.fare_amount,
        off_peak_fare_max: payload.fare_amount,
        peak_fare_min: payload.fare_amount,
        peak_fare_max: payload.fare_amount,
        headway_minutes: 10,
        estimated_minutes: estMins,
        verification_status: "crowdsourced",
      };

      return updated.map((pack) => {
        if (pack.pack_id !== targetPackId) return pack;
        const nextStops = [...pack.stops];
        if (!nextStops.some((s) => s.slug === origStop.slug)) nextStops.push(origStop);
        if (!nextStops.some((s) => s.slug === destStop.slug)) nextStops.push(destStop);
        return {
          ...pack,
          stops: nextStops,
          corridors: [...pack.corridors, newCorridor],
        };
      });
    },
    [visibleStops],
  );

  const handleSubmitTrip = async (payload: TripSubmitInput): Promise<void> => {
    const explicitOrigCoords =
      payload.origin_longitude !== undefined && payload.origin_latitude !== undefined
        ? ([payload.origin_longitude, payload.origin_latitude] as const)
        : null;
    const explicitDestCoords =
      payload.destination_longitude !== undefined && payload.destination_latitude !== undefined
        ? ([payload.destination_longitude, payload.destination_latitude] as const)
        : null;
    const resolvedOrig = resolveReportStop(visibleStops, payload.origin_label, explicitOrigCoords);
    const resolvedDest = resolveReportStop(visibleStops, payload.destination_label, explicitDestCoords);
    const enrichedPayload: TripSubmitInput = {
      ...payload,
      origin_longitude: payload.origin_longitude ?? resolvedOrig?.longitude,
      origin_latitude: payload.origin_latitude ?? resolvedOrig?.latitude,
      destination_longitude: payload.destination_longitude ?? resolvedDest?.longitude,
      destination_latitude: payload.destination_latitude ?? resolvedDest?.latitude,
    };
    const submission = await submitTripOrQueueOffline(enrichedPayload);
    if (submission.queuedOffline) outbox.onQueued();

    let snappedCoords: readonly (readonly [number, number])[] | undefined;
    if (
      navigator.onLine &&
      resolvedOrig &&
      resolvedDest &&
      (resolvedOrig.slug.startsWith("user-stop-") ||
        resolvedDest.slug.startsWith("user-stop-") ||
        resolvedOrig.slug.startsWith("local-stop-") ||
        resolvedDest.slug.startsWith("local-stop-"))
    ) {
      const snapped = await snapWaypointsToStreets([
        [resolvedOrig.longitude, resolvedOrig.latitude],
        [resolvedDest.longitude, resolvedDest.latitude],
      ]);
      if (snapped.didSnap && snapped.coordinates.length >= 2) {
        snappedCoords = snapped.coordinates;
      }
    }

    await updatePacks((current) => applyLocalTripToPacks(current, enrichedPayload, {
      origin: resolvedOrig, destination: resolvedDest, snappedCoords,
    }));
    if (!submission.queuedOffline && navigator.onLine) void refreshPacks().catch(() => false);
    if (search.isCurrent()) {
      search.replaceRoute({
        originQuery: resolvedOrig?.name ?? payload.origin_label,
        destinationQuery: resolvedDest?.name ?? payload.destination_label,
        originPin: selectedStopPin(resolvedOrig), destinationPin: selectedStopPin(resolvedDest),
      });
      setDockState((current) => (current === "minimized" ? "default" : current));
    }

    pushToast(
      submission.queuedOffline
        ? "Fare saved on this device. We'll retry sending it automatically."
        : `Saved ${activeCurrencySymbol}${payload.fare_amount} for ${payload.origin_label} to ${payload.destination_label}.`,
    );
  };

  const handleSaveTracedRoute = async (payload: TracedRouteSavePayload): Promise<void> => {
    const { saved, coordinates } = await saveTraceGeometry(payload);
    const origStop = findNearbyOrExactStop(
      visibleStops, payload.originSlug, payload.originLabel, payload.originCoords,
    ) ?? synthesizeCustomStopItem(payload.originLabel, payload.originCoords, saved?.origin_slug, saved?.pack_id);
    const destStop = findNearbyOrExactStop(
      visibleStops, payload.destinationSlug, payload.destinationLabel, payload.destinationCoords,
    ) ?? synthesizeCustomStopItem(
      payload.destinationLabel, payload.destinationCoords,
      visibleStops.some((stop) => stop.slug === saved?.destination_slug) ? null : saved?.destination_slug,
      saved?.pack_id,
    );
    await updatePacks((current) => upsertCommunityTracedCorridor(current, {
      origStop,
      destStop,
      targetSlug: saved?.corridor_slug ?? payload.corridorSlug,
      targetPackId: saved?.pack_id,
      coordinates,
      hasPendingTrace: !saved,
    }), !saved);

    const bindOrigin = originPin && !originPin.stopSlug && matchesTraceLeg(activeItinerary?.legs[0], payload);
    const bindDestination = (payload.isDestinationEdited || (destinationPin && !destinationPin.stopSlug)) &&
      matchesTraceLeg(activeItinerary?.legs.at(-1), payload);
    if (search.isCurrent() && (bindOrigin || bindDestination)) {
      search.replaceRoute({
        originQuery, destinationQuery,
        originPin: bindOrigin ? selectedStopPin(origStop, originQuery, payload.originCoords) : originPin,
        destinationPin: bindDestination
          ? selectedStopPin(destStop, destinationQuery, payload.destinationCoords) : destinationPin,
      });
    }
    if (!saved) return pushToast("Manual route line saved on this device only.");
    rememberTraceUpdate(saved);
    const pingedCount = saved.pinged_commuter_count;
    pushToast(pingedCount > 0
      ? `Route line saved — pinged ${pingedCount} rider${pingedCount === 1 ? "" : "s"} in this area.`
      : "Updated route line saved on map.");
  };

  const handleAskCommutersNearby = async (): Promise<void> => {
    const question = search.targets?.question;
    if (!question || !search.isCurrent() || isAskingLive || !isOnline) return;
    setIsAskingLive(true);
    try {
      const created = await askLiveFareQuestion(question);
      setLiveQuestion(created);
      savePersistedQuestionState(created);
      try {
        window.localStorage.setItem(OWN_QUESTION_ID_KEY, created.question_id);
      } catch {
        // Ignore storage error
      }
      maybeCelebrateQuestionAnswer(created);
      pushToast(
        created.dispatched_count > 0
          ? `Sent this question to ${created.dispatched_count} commuters.`
          : "Fare question posted for commuters on this route.",
      );
    } catch {
      pushToast("Could not post live question right now. Showing saved route fares.");
    } finally {
      setIsAskingLive(false);
    }
  };

  const handleDismissLiveQuestion = useCallback(() => {
    setLiveQuestion(null);
    savePersistedQuestionState(null);
    try {
      window.localStorage.removeItem(OWN_QUESTION_ID_KEY);
    } catch {
      // Ignore storage error
    }
  }, []);

  const syncAnalyzedFareToLocalPacks = useCallback(
    async (originLabel: string, destinationLabel: string, summary: FareSummaryView | null) => {
      if (!summary || summary.sample_count <= 0 || summary.median_fare <= 0) {
        return;
      }
      if (navigator.onLine) await refreshPacks().catch(() => false);
      await updatePacks((current) => applyFareSummary(current, originLabel, destinationLabel, summary));
    },
    [refreshPacks, updatePacks],
  );

  const handleRefreshQuestion = async (): Promise<void> => {
    if (!liveQuestion) {
      return;
    }
    try {
      const refreshed = await fetchQuestionStatus(liveQuestion.question_id);
      setLiveQuestion(refreshed);
      savePersistedQuestionState(refreshed);
      maybeCelebrateQuestionAnswer(refreshed);
      if (refreshed.analysis) {
        await syncAnalyzedFareToLocalPacks(
          refreshed.origin_label,
          refreshed.destination_label,
          refreshed.analysis,
        );
        pushToast("Updated fare answers loaded.");
      }
    } catch {
      pushToast("Could not check for new replies right now.");
    }
  };

  const handleAnswerSurvey = async (
    targetId: string,
    payload: SurveyAnswerInput,
    isQuestion = false,
  ): Promise<void> => {
    if (isQuestion) {
      const updated = await replyToOpenQuestion(targetId, payload);
      dismissPrompt(targetId);
      if (liveQuestion?.question_id === targetId) {
        setLiveQuestion(updated);
        savePersistedQuestionState(updated);
        maybeCelebrateQuestionAnswer(updated);
      }
      if (updated.analysis) {
        await syncAnalyzedFareToLocalPacks(
          updated.origin_label,
          updated.destination_label,
          updated.analysis,
        );
      }
      pushToast("Thanks — your fare answer was added.");
      return;
    }
    const submission = await submitSurveyAnswerOrQueue(targetId, payload);
    dismissPrompt(targetId);
    if (submission.queuedOffline) outbox.onQueued();
    pushToast(
      submission.queuedOffline
        ? "Your answer was saved offline and will sync shortly."
        : payload.is_skipped
          ? "Question skipped."
          : "Thanks — your fare report helped update this route.",
    );
  };

  const handleSyncPacks = async (): Promise<void> => {
    try {
      const didRefresh = await refreshPacks();
      pushToast(didRefresh ? "Offline routes and fares updated." : "Keeping your current saved routes.");
    } catch {
      pushToast("Offline — using routes saved on your device.");
    }
  };

  const openShareFareModal = (): void => {
    if (!search.targets || !search.isCurrent()) return;
    setShareOpenRequest({ nonce: Date.now(), ...search.targets.prefill });
  };

  const isDockMinimized = dockState === "minimized";
  const isDockDragging = dragSheetHeightPx !== null;

  const handleDockPointerDown = (ptrEvt: React.PointerEvent<HTMLButtonElement>): void => {
    if (ptrEvt.button !== 0) {
      return;
    }
    const dockEl = dockRef.current;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const isMobileSheet = vw < 960;
    const startHeightPx = dockEl ? dockEl.getBoundingClientRect().height : MINIMIZED_SHEET_PX;
    dockDragRef.current = {
      pointerId: ptrEvt.pointerId,
      startY: ptrEvt.clientY,
      startHeightPx,
      startTimeMs: performance.now(),
      lastY: ptrEvt.clientY,
      moved: false,
      isMobileSheet,
    };
    ptrEvt.currentTarget.setPointerCapture(ptrEvt.pointerId);
  };

  const handleDockPointerMove = (ptrEvt: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = dockDragRef.current;
    if (!drag || drag.pointerId !== ptrEvt.pointerId) {
      return;
    }
    drag.lastY = ptrEvt.clientY;
    const deltaY = ptrEvt.clientY - drag.startY;
    if (!drag.moved && Math.abs(deltaY) < 6) {
      return;
    }
    drag.moved = true;
    if (drag.isMobileSheet) {
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const maxSheetPx = Math.min(Math.round(vh * 0.85), Math.max(220, vh - 66));
      const clampedPx = Math.round(
        Math.max(MINIMIZED_SHEET_PX, Math.min(maxSheetPx, drag.startHeightPx - deltaY)),
      );
      setDragSheetHeightPx(clampedPx);
    }
  };

  const finishDockDrag = (ptrEvt: React.PointerEvent<HTMLButtonElement>, cancelled = false): void => {
    const drag = dockDragRef.current;
    if (!drag || drag.pointerId !== ptrEvt.pointerId) {
      return;
    }
    dockDragRef.current = null;
    if (ptrEvt.currentTarget.hasPointerCapture(ptrEvt.pointerId)) {
      ptrEvt.currentTarget.releasePointerCapture(ptrEvt.pointerId);
    }
    const finalHeightPx = dragSheetHeightPx;
    setDragSheetHeightPx(null);

    if (cancelled) {
      return;
    }

    const deltaY = ptrEvt.clientY - drag.startY;
    if (!drag.moved) {
      // Clean tap on the pill toggles between minimized and open
      setDockState((curr) => (curr === "minimized" ? "default" : "minimized"));
      return;
    }

    if (!drag.isMobileSheet) {
      if (Math.abs(deltaY) >= 24) {
        setDockState((curr) => (curr === "minimized" ? "default" : "minimized"));
      }
      return;
    }

    const vh = document.documentElement.clientHeight || window.innerHeight;
    const elapsedMs = Math.max(1, performance.now() - drag.startTimeMs);
    const velocityPxPerMs = deltaY / elapsedMs;
    const currentPx = finalHeightPx ?? Math.max(MINIMIZED_SHEET_PX, drag.startHeightPx - deltaY);

    if (velocityPxPerMs > 0.35) {
      // Fast flick downward
      if (dockState === "expanded" && currentPx > vh * 0.44) {
        setDockState("default");
      } else {
        setDockState("minimized");
      }
      return;
    }
    if (velocityPxPerMs < -0.35) {
      // Fast flick upward
      if (dockState === "minimized" && currentPx < vh * 0.62) {
        setDockState("default");
      } else {
        setDockState("expanded");
      }
      return;
    }

    if (currentPx < vh * 0.28) {
      setDockState("minimized");
    } else if (currentPx < vh * 0.66) {
      setDockState("default");
    } else {
      setDockState("expanded");
    }
  };

  const handleDockHandleKeyDown = (keyEvt: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (keyEvt.key === "ArrowDown") {
      keyEvt.preventDefault();
      setDockState((curr) => (curr === "expanded" ? "default" : "minimized"));
    } else if (keyEvt.key === "ArrowUp") {
      keyEvt.preventDefault();
      setDockState((curr) => (curr === "minimized" ? "default" : "expanded"));
    }
  };

  const activeSheetHeight =
    dragSheetHeightPx !== null ? `${dragSheetHeightPx}px` : DOCK_HEIGHT_BY_STATE[dockState];
  const hideDockBody =
    isDockMinimized && (dragSheetHeightPx === null || dragSheetHeightPx <= MINIMIZED_SHEET_PX + 24);

  const compactOrigin = shortenEndpointLabel(search.targets?.origin.label ?? originQuery);
  const compactDestination = shortenEndpointLabel(search.targets?.destination.label ?? destinationQuery);
  const compactFareBadge = activeItinerary?.legs.some((leg) => leg.legKind === "transit")
    ? activeItinerary.totalFareMax <= 0
      ? "No fare set"
      : activeItinerary.hasUnpricedLegs
        ? `${activeCurrencySymbol}${activeItinerary.totalFareMin}+`
        : activeItinerary.totalFareMin === activeItinerary.totalFareMax
          ? `${activeCurrencySymbol}${activeItinerary.totalFareMin}`
          : `${activeCurrencySymbol}${activeItinerary.totalFareMin}–${activeCurrencySymbol}${activeItinerary.totalFareMax}`
    : null;

  const isOwnLiveQuestion = useMemo(() => {
    if (!liveQuestion) {
      return false;
    }
    if (
      currentDeviceId &&
      liveQuestion.asker_device_id &&
      liveQuestion.asker_device_id === currentDeviceId
    ) {
      return true;
    }
    try {
      const ownId = window.localStorage.getItem(OWN_QUESTION_ID_KEY);
      return Boolean(ownId && ownId === liveQuestion.question_id);
    } catch {
      return false;
    }
  }, [currentDeviceId, liveQuestion]);

  return (
    <div
      className={[
        "spatial-stage",
        isDockMinimized ? "is-dock-minimized" : "",
        isDockDragging ? "is-dock-dragging" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={{ "--sheet-height": activeSheetHeight } as CSSProperties}
    >
      <header className="floating-topbar">
        <div className="topbar-cluster topbar-brand-cluster">
          <div className="brand-lockup">
            <IconBrandMark size={22} />
            <h1 className="brand-name">Wayfare</h1>
          </div>
          <span
            className={`telemetry-badge ${isOnline ? "" : "is-offline"}`}
            data-testid="connectivity-pill"
          >
            <span className={`telemetry-dot ${isOnline ? "is-live" : ""}`} aria-hidden="true" />
            <span className="telemetry-label">{isOnline ? "Online" : "Offline"}</span>
          </span>
        </div>

        <div className="topbar-cluster topbar-actions-cluster">
          <a
            className="btn btn-icon"
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Wayfare on GitHub"
            data-testid="topbar-github-link"
          >
            <IconGitHub size={16} />
          </a>

          <button
            type="button"
            className="btn btn-icon"
            aria-label={theme === "dark" ? "Switch to cream light mode" : "Switch to dark mode"}
            onClick={() => setTheme((curr) => (curr === "dark" ? "light" : "dark"))}
            data-testid="theme-toggle-btn"
          >
            {theme === "dark" ? <IconSun size={17} /> : <IconMoon size={17} />}
          </button>

          <button
            type="button"
            className="btn btn-icon"
            aria-label="Open settings"
            popoverTarget="preferences-popover"
            data-testid="open-preferences-btn"
          >
            <IconSliders size={17} />
          </button>
        </div>
      </header>

      <div className="map-stage-layer">
        <TransitMap
          packs={allPacks}
          activeItinerary={activeItinerary}
          isOnline={isOnline}
          isDockMinimized={isDockMinimized}
          onRequestMinimizeDock={(reason) => {
            if (reason === "trace") {
              if (window.innerWidth < 1100) {
                setDockState("minimized");
              }
            } else {
              setDockState((curr) => (curr === "expanded" ? "default" : curr));
            }
          }}
          onRegionChange={setRegionCode}
          onPickOrigin={(stopName, pin) => {
            setDockState((curr) => (curr === "minimized" ? "default" : curr));
            search.changeOrigin(stopName, pin, true);
          }}
          onPickDestination={(stopName, pin) => {
            setDockState((curr) => (curr === "minimized" ? "default" : curr));
            search.changeDestination(stopName, pin, true);
          }}
          onRequestLocation={() => bridge.requestCurrentLocation()}
          onLocationError={(message) => pushToast(message)}
          onSaveTracedRoute={handleSaveTracedRoute}
        />
      </div>

      <main
        ref={dockRef}
        className={[
          "command-dock",
          isDockMinimized ? "is-minimized" : "",
          dockState === "expanded" ? "is-expanded" : "",
          isDockDragging ? "is-dragging" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-label="Route and fare finder"
        data-testid="command-dock"
      >
        <div className="sheet-grabber-bar">
          <button
            type="button"
            className="sheet-grabber-btn"
            onPointerDown={handleDockPointerDown}
            onPointerMove={handleDockPointerMove}
            onPointerUp={(e) => finishDockDrag(e, false)}
            onPointerCancel={(e) => finishDockDrag(e, true)}
            onClick={(e) => {
              if (e.detail === 0) {
                setDockState((curr) => (curr === "minimized" ? "default" : "minimized"));
              }
            }}
            onKeyDown={handleDockHandleKeyDown}
            aria-expanded={!isDockMinimized}
            aria-controls="command-dock-body"
            aria-label={
              isDockMinimized
                ? "Drag up or tap to show route and fare finder"
                : "Drag down or tap to minimize route and fare finder"
            }
            data-testid="sheet-detent-btn"
          >
            <span className="sheet-grabber-pill" aria-hidden="true" />
            {hideDockBody ? (
              <span className="dock-minimized-peek">
                {compactOrigin && compactDestination ? (
                  <>
                    <span className="dock-summary-stop">{compactOrigin}</span>
                    <IconArrowRight size={12} />
                    <span className="dock-summary-stop">{compactDestination}</span>
                  </>
                ) : (
                  <span>Where are you going?</span>
                )}
                {compactFareBadge ? (
                  <span className="dock-summary-fare tabular-nums">{compactFareBadge}</span>
                ) : null}
              </span>
            ) : null}
          </button>
        </div>

        <div id="command-dock-body" className="dock-scroll" hidden={hideDockBody}>
          {firstPendingPrompt ? (
            <div className="pending-alert" role="region" aria-label="Commuter fare question">
              <div style={{ fontSize: "0.82rem", lineHeight: 1.4 }}>
                <div
                  style={{
                    fontSize: "0.71rem",
                    fontWeight: 700,
                    color: "var(--accent-amber)",
                  }}
                >
                  Do you know this fare?
                </div>
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "0.3rem",
                    fontWeight: 600,
                    marginTop: "0.14rem",
                  }}
                >
                  <span>{firstPendingPrompt.origin_label}</span>
                  <IconArrowRight size={12} />
                  <span>{firstPendingPrompt.destination_label}</span>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-pill"
                onClick={() => setActiveSurvey(firstPendingPrompt)}
                data-testid="pending-survey-btn"
              >
                Answer
              </button>
            </div>
          ) : null}

          <AskTfareView
            region={region}
            searchHint={search.searchHint}
            stops={visibleStops}
            originQuery={originQuery}
            destinationQuery={destinationQuery}
            onOriginChange={search.changeOrigin}
            onDestinationChange={search.changeDestination}
            onSearch={search.search}
            onSwap={search.swap}
            onApplyQuickRoute={search.applyQuickRoute}
            onOpenShareFare={openShareFareModal}
            itinerary={activeItinerary}
            searchStatus={search.searchStatus}
            canAsk={Boolean(search.targets?.question)}
            currencySymbol={activeCurrencySymbol}
            isOnline={isOnline}
            liveQuestion={liveQuestion}
            isOwnLiveQuestion={isOwnLiveQuestion}
            isAskingLive={isAskingLive}
            onAskCommutersNearby={handleAskCommutersNearby}
            onRefreshQuestion={handleRefreshQuestion}
            onDismissQuestion={handleDismissLiveQuestion}
            onAnswerLiveQuestion={(question) =>
              setActiveSurvey({
                id: question.question_id,
                targetKind: "question",
                origin_label: question.origin_label,
                destination_label: question.destination_label,
              })
            }
          />

          <OpenSourceCard isOnline={isOnline} />
        </div>
      </main>

      <AssistiveOrb
        region={region}
        isOnline={isOnline}
        bridge={bridge}
        stops={visibleStops}
        currencySymbol={activeCurrencySymbol}
        currencyCode={activeCurrencyCode}
        isMotionPulsePaused={preferences.isMotionPulsePaused}
        openRequest={shareOpenRequest}
        onToggleMotionPause={() =>
          void handleUpdatePreferences({
            ...preferences,
            isMotionPulsePaused: !preferences.isMotionPulsePaused,
          })
        }
        onSubmitTrip={handleSubmitTrip}
      />

      <MicroSurveyDialog
        survey={activeSurvey}
        currencySymbol={activeCurrencySymbol}
        onClose={() => setActiveSurvey(null)}
        onSubmit={handleAnswerSurvey}
      />

      <PreferencesPanel
        preferences={preferences}
        outbox={outbox}
        onUpdatePreferences={handleUpdatePreferences}
        onTogglePush={handleTogglePush}
        isPushBusy={isPushBusy}
        onSyncPacks={handleSyncPacks}
        onSimulateMotion={() => triggerSimulatedMotion(true)}
      />

      <ConfettiPop burstKey={confettiBurstKey} />
      <ToastRegion toasts={toasts} onDismiss={dismissToast} onClearAll={clearAllToasts} />
    </div>
  );
}

function resolveReportStop(
  stops: readonly StopZoneItem[], label: string, coords: readonly [number, number] | null,
): StopZoneItem | undefined {
  if (!coords) return resolveStopMatches(stops, label)[0];
  return findNearbyOrExactStop(stops, "", label, coords) ?? synthesizeCustomStopItem(label, coords);
}

function selectedStopPin(stop?: StopZoneItem, query?: string, coords?: readonly [number, number]) {
  if (!stop) return null;
  return {
    label: query?.trim() ?? stop.name,
    latitude: coords?.[1] ?? stop.latitude, longitude: coords?.[0] ?? stop.longitude,
    nearestStopSlug: stop.slug, stopSlug: stop.slug,
  };
}

function findNearbyOrExactStop(
  stops: readonly StopZoneItem[], slug: string, label: string, coords: readonly [number, number],
): StopZoneItem | undefined {
  const nearby = stops.filter((stop) =>
    haversineDistanceMeters(coords[1], coords[0], stop.latitude, stop.longitude) <= 25,
  );
  return nearby.find((stop) => stop.slug === slug) ?? resolveStopMatches(nearby, label)[0];
}

function synthesizeCustomStopItem(
  label: string,
  coords: readonly [number, number],
  preferredSlug?: string | null,
  preferredPackId?: string | null,
): StopZoneItem {
  const cleaned = label.trim() || "Community Stop";
  const slugTail = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const identity = [Math.round(coords[1] * 1e6), Math.round(coords[0] * 1e6)].join("-");
  return {
    slug: preferredSlug || `user-stop-${slugTail || "place"}-${identity}`,
    name: cleaned,
    aliases: [cleaned.toLowerCase()],
    zone_name: "Community Stop",
    boarding_hint: "Confirm a boarding point locally.",
    latitude: coords[1],
    longitude: coords[0],
    pack_id: preferredPackId || "ng-nationwide",
  };
}

async function saveTraceGeometry(payload: TracedRouteSavePayload) {
  const taps = distinctTracePoints([payload.originCoords, ...payload.waypoints, payload.destinationCoords]);
  if (!isDirectedRoad(taps, taps)) throw new Error("Check the route points and try again.");
  if (!navigator.onLine) {
    if (payload.snapToRoads) {
      throw new Error("Reconnect or turn off Snap to streets to save a manual line on this device.");
    }
    return { saved: null, coordinates: taps };
  }

  const message = payload.snapToRoads
    ? "Could not confirm the snapped route. Try again or turn off Snap to streets to save a manual line."
    : "Could not confirm the route line. Check your connection and try again.";
  const preview = payload.preSnappedCoordinates;
  if (payload.snapToRoads && !isDirectedRoad(preview, taps)) throw new Error(message);
  const saved = await submitTracedRouteEdit({
    corridor_slug: payload.corridorSlug,
    origin_label: payload.originLabel,
    destination_label: payload.destinationLabel,
    origin_coords: payload.originCoords,
    destination_coords: payload.destinationCoords,
    waypoints: payload.waypoints,
    snap_to_roads: payload.snapToRoads,
  }).catch(() => { throw new Error(message); });
  const coordinates = distinctTracePoints(saved.coordinates);
  if (!isDirectedRoad(coordinates, taps)) throw new Error(message);
  if (payload.snapToRoads && !matchesRawTaps(preview, taps) && matchesRawTaps(coordinates, taps)) {
    throw new Error(message);
  }
  return { saved, coordinates };
}


function matchesRawTaps(line: CorridorItem["coordinates"], taps: CorridorItem["coordinates"]): boolean {
  // Older servers echoed the taps rounded to six decimals when snapping failed.
  return line.length === taps.length && line.every(([lon, lat], index) =>
    Math.abs(lon - taps[index]![0]) <= 0.000001 && Math.abs(lat - taps[index]![1]) <= 0.000001,
  );
}

function matchesTraceLeg(leg: RouteLegOption | undefined, payload: TracedRouteSavePayload): boolean {
  return leg?.legKind === "transit" && leg.originSlug === payload.originSlug &&
    leg.destinationSlug === payload.destinationSlug && (!payload.corridorSlug || leg.corridorSlug === payload.corridorSlug);
}

function rememberTraceUpdate(saved: RouteTraceEditResult): void {
  try {
    const seenRaw = window.sessionStorage.getItem(SEEN_ROUTE_UPDATES_KEY);
    const seen = new Set(seenRaw ? (JSON.parse(seenRaw) as string[]) : []);
    seen.add(`${saved.corridor_slug}:${saved.updated_at}`);
    window.sessionStorage.setItem(SEEN_ROUTE_UPDATES_KEY, JSON.stringify([...seen]));
  } catch {
    // Session storage may be unavailable even after a confirmed save.
  }
}

function upsertCommunityTracedCorridor(
  packs: readonly CompiledCityPack[],
  params: {
    readonly origStop: CompiledCityPack["stops"][number] | undefined;
    readonly destStop: CompiledCityPack["stops"][number] | undefined;
    readonly targetSlug: string | null;
    readonly targetPackId?: string | null;
    readonly coordinates: readonly (readonly [number, number])[];
    readonly hasPendingTrace: boolean;
  },
): CompiledCityPack[] {
  const {
    origStop,
    destStop,
    targetSlug,
    targetPackId: explicitPackId,
    coordinates,
  } = params;
  if (!origStop || !destStop || coordinates.length < 2) {
    return [...packs];
  }
  const distKm = Math.max(1, polylineDistanceMeters(coordinates) / 1000);
  const rawMins = distKm <= 18 ? distKm * 2.1 : 10 + distKm * 1.1;
  const estMins = Math.max(5, Math.min(960, Math.round(rawMins)));

  const riversAbiaPacks = new Set([
    "ng-rivers-ph",
    "ng-abia-umuahia",
    "ng-rivers-abia-corridor",
  ]);
  const resolvedPackId =
    explicitPackId && packs.some((pack) => pack.pack_id === explicitPackId)
      ? explicitPackId
      : origStop.pack_id && origStop.pack_id === destStop.pack_id
        ? origStop.pack_id
        : origStop.pack_id &&
            destStop.pack_id &&
            riversAbiaPacks.has(origStop.pack_id) &&
            riversAbiaPacks.has(destStop.pack_id)
          ? "ng-rivers-abia-corridor"
          : packs.some((pack) => pack.pack_id === "ng-nationwide")
            ? "ng-nationwide"
            : (origStop.pack_id ?? packs[0]?.pack_id ?? "ng-rivers-ph");

  let updatedExisting = false;
  const mapped = packs.map((pack) => {
    const shouldAttachStops = pack.pack_id === resolvedPackId;
    const baseStops = pack.stops.map((stop) =>
      stop.slug === destStop.slug && isCommunityCustomStop(destStop) ? destStop : stop,
    );
    const nextStops = shouldAttachStops ? [...baseStops] : baseStops;
    if (shouldAttachStops) {
      if (!nextStops.some((stop) => stop.slug === origStop.slug)) {
        nextStops.push(origStop);
      }
      if (!nextStops.some((stop) => stop.slug === destStop.slug)) {
        nextStops.push(destStop);
      }
    }
    return {
      ...pack,
      stops: nextStops,
      corridors: pack.corridors.map((corr) => {
        if (corr.origin_slug === origStop.slug && corr.destination_slug === destStop.slug) {
          updatedExisting = true;
          return {
            ...corr,
            coordinates,
            estimated_minutes: estMins,
            verification_status: "community_traced",
            has_pending_trace: params.hasPendingTrace,
          };
        }
        return corr;
      }),
    };
  });

  if (updatedExisting) {
    return mapped;
  }


  const resolvedSlug =
    targetSlug && !packs.some((p) => p.corridors.some((c) => c.slug === targetSlug))
      ? targetSlug
      : `traced-${origStop.slug}-to-${destStop.slug}`;

  // A new trace records a path, not the vehicle or fare of the trip that was edited.
  const newCorridor: CorridorItem = {
    slug: resolvedSlug,
    origin_slug: origStop.slug,
    destination_slug: destStop.slug,
    callout_label: "",
    vehicle_modes: [],
    coordinates,
    off_peak_fare_min: 0,
    off_peak_fare_max: 0,
    peak_fare_min: 0,
    peak_fare_max: 0,
    headway_minutes: 10,
    estimated_minutes: estMins,
    verification_status: "community_traced",
    has_pending_trace: params.hasPendingTrace,
  };

  return mapped.map((pack) => {
    if (pack.pack_id !== resolvedPackId) {
      return pack;
    }
    return {
      ...pack,
      corridors: [...pack.corridors, newCorridor],
    };
  });
}

function shortenEndpointLabel(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) {
    return "";
  }
  const primary = trimmed.split("/")[0]?.trim() || trimmed;
  return primary
    .replace(/\s+(Junction|Central Hub|Flyover|Motor Park)$/i, "")
    .trim()
    .slice(0, 20);
}
