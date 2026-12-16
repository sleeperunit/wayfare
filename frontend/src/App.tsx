import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { latLngToCell } from "h3-js";
import {
  askLiveFareQuestion,
  ensureRegisteredIdentity,
  fetchMyLatestQuestion,
  fetchOpenCommunityQuestions,
  fetchPendingSurveys,
  fetchQuestionStatus,
  fetchRecentAreaRouteUpdates,
  fetchVapidPublicKey,
  flushOfflineOutbox,
  replyToOpenQuestion,
  submitSurveyAnswerOrQueue,
  submitTracedRouteEdit,
  submitTripOrQueueOffline,
  syncCityPacksFromServer,
  syncDevicePresence,
  type SurveyAnswerInput,
  type TripSubmitInput,
} from "./api/client";
import { getOrCreateAnonymousIdentity } from "./storage/anonymous_identity";
import { searchNearbyMapPlaces } from "./api/geocoder";
import { snapWaypointsToStreets } from "./api/road_snapper";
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
import { MicroSurveyDialog, type SurveyPromptTarget } from "./components/MicroSurveyDialog";
import { GITHUB_REPO_URL, OpenSourceCard } from "./components/OpenSourceCard";
import { PreferencesPanel } from "./components/PreferencesPanel";
import { ToastRegion } from "./components/ToastRegion";
import { type TracedRouteSavePayload, TransitMap } from "./components/TransitMap";
import {
  type CustomEndpointPin,
  type CustomEndpointsInput,
  findOfflineItineraries,
  haversineDistanceMeters,
  polylineDistanceMeters,
  resolveStopMatches,
  stitchRoadCoordinatesBetweenStops,
} from "./domain/offline_router";
import { BUNDLED_CITY_PACKS } from "./packs/bundled_packs";
import {
  listQueuedMutations,
  loadCachedPacks,
  loadUserPreferences,
  saveCachedPacks,
  saveUserPreferences,
} from "./storage/offline_store";
import type {
  CompiledCityPack,
  CorridorItem,
  FareSummaryView,
  ItineraryResult,
  LiveQuestionState,
  PendingSurveyItem,
  StopZoneItem,
  ToastNotice,
  UserPreferences,
} from "./types";
import type { RoutingWorkerRequest, RoutingWorkerResponse } from "./workers/routing.worker";

const ALL_PACK_IDS = [
  "ng-rivers-ph",
  "ng-abia-umuahia",
  "ng-rivers-abia-corridor",
  "ng-nationwide",
] as const;

const DEFAULT_PREFS: UserPreferences = {
  activePackIds: ALL_PACK_IDS,
  commuteZoneSlugs: ["lagos-oshodi", "abuja-utako-berger", "rumuokoro", "isi-gate"],
  weeklySurveyCap: 2,
  quietHoursStart: "21:30",
  quietHoursEnd: "06:30",
  isSurveysPaused: false,
  isMotionPulsePaused: false,
  isPushEnabled: false,
};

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
const LAST_ROUTE_STORAGE_KEY = "wayfare-last-route";
const DEFAULT_ORIGIN_QUERY = "Rumuokoro Junction";
const DEFAULT_DESTINATION_QUERY = "Waterlines Junction";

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

interface PersistedRouteState {
  readonly originQuery: string;
  readonly destinationQuery: string;
  readonly originPin: CustomEndpointPin | null;
  readonly destinationPin: CustomEndpointPin | null;
}

function loadPersistedRouteState(): PersistedRouteState {
  try {
    const raw = window.localStorage.getItem(LAST_ROUTE_STORAGE_KEY);
    if (!raw) {
      return {
        originQuery: DEFAULT_ORIGIN_QUERY,
        destinationQuery: DEFAULT_DESTINATION_QUERY,
        originPin: null,
        destinationPin: null,
      };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedRouteState>;
    const orig = typeof parsed.originQuery === "string" ? parsed.originQuery.trim() : "";
    const dest = typeof parsed.destinationQuery === "string" ? parsed.destinationQuery.trim() : "";
    if (!orig || !dest) {
      return {
        originQuery: DEFAULT_ORIGIN_QUERY,
        destinationQuery: DEFAULT_DESTINATION_QUERY,
        originPin: null,
        destinationPin: null,
      };
    }
    return {
      originQuery: orig,
      destinationQuery: dest,
      originPin: parsed.originPin ?? null,
      destinationPin: parsed.destinationPin ?? null,
    };
  } catch {
    return {
      originQuery: DEFAULT_ORIGIN_QUERY,
      destinationQuery: DEFAULT_DESTINATION_QUERY,
      originPin: null,
      destinationPin: null,
    };
  }
}

function savePersistedRouteState(state: PersistedRouteState): void {
  try {
    if (!state.originQuery.trim() || !state.destinationQuery.trim()) {
      return;
    }
    window.localStorage.setItem(LAST_ROUTE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function App() {
  const bridge = useMemo(() => new WebDeviceBridge(), []);
  const workerRef = useRef<Worker | null>(null);
  const latestRoutingRequestIdRef = useRef<string>("");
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
  const initialRoute = useMemo(() => loadPersistedRouteState(), []);
  const [allPacks, setAllPacks] = useState<readonly CompiledCityPack[]>(BUNDLED_CITY_PACKS);
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_PREFS);
  const [isOnline, setIsOnline] = useState<boolean>(() => navigator.onLine);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [originQuery, setOriginQuery] = useState(initialRoute.originQuery);
  const [destinationQuery, setDestinationQuery] = useState(initialRoute.destinationQuery);
  const [originPin, setOriginPin] = useState<CustomEndpointPin | null>(initialRoute.originPin);
  const [destinationPin, setDestinationPin] = useState<CustomEndpointPin | null>(
    initialRoute.destinationPin,
  );
  const [itineraries, setItineraries] = useState<ItineraryResult[]>([]);
  const [selectedItineraryIndex, setSelectedItineraryIndex] = useState(0);
  const [liveQuestion, setLiveQuestion] = useState<LiveQuestionState | null>(() =>
    loadPersistedQuestionState(),
  );
  const [isAskingLive, setIsAskingLive] = useState(false);
  const [pendingSurveys, setPendingSurveys] = useState<PendingSurveyItem[]>([]);
  const [communityQuestions, setCommunityQuestions] = useState<LiveQuestionState[]>([]);
  const [activeSurvey, setActiveSurvey] = useState<PendingSurveyItem | SurveyPromptTarget | null>(
    null,
  );
  const [shareOpenRequest, setShareOpenRequest] = useState<ShareFareOpenRequest | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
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

  const runRouteSearch = useCallback(
    (
      originText: string,
      destinationText: string,
      targetPacks: readonly CompiledCityPack[],
      customEndpoints?: CustomEndpointsInput,
    ) => {
      if (!originText.trim() || !destinationText.trim()) {
        latestRoutingRequestIdRef.current = crypto.randomUUID();
        setItineraries([]);
        return;
      }
      const requestId = crypto.randomUUID();
      latestRoutingRequestIdRef.current = requestId;
      const worker = workerRef.current;
      if (worker) {
        const request: RoutingWorkerRequest = {
          requestId,
          packs: targetPacks,
          originQuery: originText,
          destinationQuery: destinationText,
          customEndpoints,
        };
        worker.postMessage(request);
        return;
      }
      setItineraries(
        findOfflineItineraries(targetPacks, originText, destinationText, customEndpoints),
      );
      setSelectedItineraryIndex(0);
    },
    [],
  );

  useEffect(() => {
    try {
      const routingWorker = new Worker(new URL("./workers/routing.worker.ts", import.meta.url), {
        type: "module",
      });
      routingWorker.addEventListener("message", (event: MessageEvent<RoutingWorkerResponse>) => {
        if (
          latestRoutingRequestIdRef.current &&
          event.data.requestId !== latestRoutingRequestIdRef.current
        ) {
          return;
        }
        setItineraries(event.data.itineraries);
        setSelectedItineraryIndex(0);
      });
      workerRef.current = routingWorker;
      return () => {
        routingWorker.terminate();
        workerRef.current = null;
      };
    } catch {
      return undefined;
    }
  }, []);

  const announceUnseenAreaUpdates = useCallback(
    async (zoneSlugs: readonly string[]) => {
      if (!navigator.onLine) return;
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

  const snapDirectCustomRouteIfNeeded = useCallback(
    async (
      originText: string,
      destinationText: string,
      packsToUse: readonly CompiledCityPack[],
      activeOriginPin: CustomEndpointPin | null,
      activeDestPin: CustomEndpointPin | null,
    ): Promise<readonly (readonly [number, number])[] | undefined> => {
      if (!navigator.onLine || (!activeOriginPin && !activeDestPin)) {
        return undefined;
      }
      const stopsInPacks = packsToUse.flatMap((pack) => pack.stops);
      const exactOrig = stopsInPacks.find(
        (stop) => stop.name.trim().toLowerCase() === originText.trim().toLowerCase(),
      );
      const exactDest = stopsInPacks.find(
        (stop) => stop.name.trim().toLowerCase() === destinationText.trim().toLowerCase(),
      );
      if (exactOrig && exactDest) {
        return undefined;
      }
      const origStop = exactOrig ?? resolveStopMatches(stopsInPacks, originText, 1)[0];
      const destStop = exactDest ?? resolveStopMatches(stopsInPacks, destinationText, 1)[0];
      const startLon = activeOriginPin?.longitude ?? origStop?.longitude;
      const startLat = activeOriginPin?.latitude ?? origStop?.latitude;
      const endLon = activeDestPin?.longitude ?? destStop?.longitude;
      const endLat = activeDestPin?.latitude ?? destStop?.latitude;
      if (
        startLon === undefined ||
        startLat === undefined ||
        endLon === undefined ||
        endLat === undefined
      ) {
        return undefined;
      }
      const snapped = await snapWaypointsToStreets([
        [startLon, startLat],
        [endLon, endLat],
      ]);
      return snapped.didSnap && snapped.coordinates.length >= 2 ? snapped.coordinates : undefined;
    },
    [],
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
      const [storedPrefs, cachedPacks, pendingMutations, localIdentity] = await Promise.all([
        loadUserPreferences(),
        loadCachedPacks(),
        listQueuedMutations(),
        getOrCreateAnonymousIdentity().catch(() => null),
      ]);
      if (isCancelled) return;
      if (localIdentity?.deviceId) {
        setCurrentDeviceId(localIdentity.deviceId);
      }
      const normalizedPrefs = { ...storedPrefs, activePackIds: ALL_PACK_IDS };
      setPreferences(normalizedPrefs);
      setQueuedCount(pendingMutations.length);
      const initialPacks = upgradeCachedPacksIfOutdated(cachedPacks, BUNDLED_CITY_PACKS);
      if (cachedPacks.length === 0 || initialPacks !== cachedPacks) {
        await saveCachedPacks(initialPacks);
      }
      setAllPacks(initialPacks);
      const savedRoute = loadPersistedRouteState();
      runRouteSearch(savedRoute.originQuery, savedRoute.destinationQuery, initialPacks, {
        originPin: savedRoute.originPin,
        destinationPin: savedRoute.destinationPin,
      });

      if (navigator.onLine) {
        try {
          const registeredIdentity = await ensureRegisteredIdentity();
          if (!isCancelled && registeredIdentity.deviceId) {
            setCurrentDeviceId(registeredIdentity.deviceId);
          }
          await syncDevicePresence(normalizedPrefs);
        } catch {
          // Keep offline identity active
        }

        let activePacks: readonly CompiledCityPack[] = initialPacks;
        try {
          const refreshed = await syncCityPacksFromServer(initialPacks);
          if (!isCancelled && refreshed.length > 0) {
            const mergedPacks = preserveLocalCommunityCorridors(refreshed, initialPacks);
            await saveCachedPacks(mergedPacks);
            setAllPacks(mergedPacks);
            activePacks = mergedPacks;
          }
        } catch {
          // Keep cached/bundled packs active
        }

        try {
          const directRoadCoordinates = await snapDirectCustomRouteIfNeeded(
            savedRoute.originQuery,
            savedRoute.destinationQuery,
            activePacks,
            savedRoute.originPin,
            savedRoute.destinationPin,
          );
          if (!isCancelled) {
            runRouteSearch(savedRoute.originQuery, savedRoute.destinationQuery, activePacks, {
              originPin: savedRoute.originPin,
              destinationPin: savedRoute.destinationPin,
              directRoadCoordinates,
            });
          }
        } catch {
          // Keep local offline route search results
        }

        try {
          const flushed = await flushOfflineOutbox();
          if (!isCancelled && flushed > 0) {
            setQueuedCount((await listQueuedMutations()).length);
            pushToast(`Sent ${flushed} saved fare report${flushed > 1 ? "s" : ""}.`);
          }
        } catch {
          // Will retry outbox flush when online
        }

        try {
          const [pending, openQs] = await Promise.all([
            fetchPendingSurveys(),
            fetchOpenCommunityQuestions(),
          ]);
          if (!isCancelled) {
            setPendingSurveys(pending);
            setCommunityQuestions(openQs);
            handleDeepLinks(pending);
          }
        } catch {
          // Ignore survey polling failure
        }

        await restoreSavedLiveQuestion();
        await announceUnseenAreaUpdates(normalizedPrefs.commuteZoneSlugs);
      }
    };

    const handleDeepLinks = (pendingList: readonly PendingSurveyItem[]): void => {
      const pathName = window.location.pathname;
      if (pathName.startsWith("/survey/")) {
        const dispatchId = pathName.replace("/survey/", "").trim();
        const found = pendingList.find((entry) => entry.dispatch_id === dispatchId);
        if (found) {
          setActiveSurvey(found);
        }
      } else if (pathName.startsWith("/questions/")) {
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
    maybeCelebrateQuestionAnswer,
    pushToast,
    runRouteSearch,
    snapDirectCustomRouteIfNeeded,
  ]);

  useEffect(() => {
    const handleOnline = (): void => {
      setIsOnline(true);
      void flushOfflineOutbox()
        .then(async (flushed) => {
          setQueuedCount((await listQueuedMutations()).length);
          if (flushed > 0) {
            pushToast(`Back online — sent ${flushed} saved report${flushed > 1 ? "s" : ""}.`);
          }
        })
        .catch(() => undefined);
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

  const handleOriginChange = useCallback(
    (nextOrigin: string, customPin?: CustomEndpointPin | null) => {
      setOriginQuery(nextOrigin);
      if (customPin !== undefined) {
        setOriginPin(customPin);
        if (customPin) {
          savePersistedRouteState({
            originQuery: nextOrigin,
            destinationQuery,
            originPin: customPin,
            destinationPin,
          });
          void snapDirectCustomRouteIfNeeded(
            nextOrigin,
            destinationQuery,
            allPacks,
            customPin,
            destinationPin,
          ).then((directRoadCoordinates) => {
            runRouteSearch(nextOrigin, destinationQuery, allPacks, {
              originPin: customPin,
              destinationPin,
              directRoadCoordinates,
            });
          });
        }
      }
    },
    [allPacks, destinationPin, destinationQuery, runRouteSearch, snapDirectCustomRouteIfNeeded],
  );

  const handleDestinationChange = useCallback(
    (nextDest: string, customPin?: CustomEndpointPin | null) => {
      setDestinationQuery(nextDest);
      if (customPin !== undefined) {
        setDestinationPin(customPin);
        if (customPin) {
          savePersistedRouteState({
            originQuery,
            destinationQuery: nextDest,
            originPin,
            destinationPin: customPin,
          });
          void snapDirectCustomRouteIfNeeded(
            originQuery,
            nextDest,
            allPacks,
            originPin,
            customPin,
          ).then((directRoadCoordinates) => {
            runRouteSearch(originQuery, nextDest, allPacks, {
              originPin,
              destinationPin: customPin,
              directRoadCoordinates,
            });
          });
        }
      }
    },
    [allPacks, originPin, originQuery, runRouteSearch, snapDirectCustomRouteIfNeeded],
  );

  const handleApplyQuickRoute = useCallback(
    (nextOrigin: string, nextDestination: string) => {
      setOriginQuery(nextOrigin);
      setDestinationQuery(nextDestination);
      setOriginPin(null);
      setDestinationPin(null);
      savePersistedRouteState({
        originQuery: nextOrigin,
        destinationQuery: nextDestination,
        originPin: null,
        destinationPin: null,
      });
      runRouteSearch(nextOrigin, nextDestination, allPacks);
    },
    [allPacks, runRouteSearch],
  );

  const handleSearchWithLiveFallback = useCallback(async (): Promise<void> => {
    let nextOriginPin = originPin;
    let nextDestPin = destinationPin;
    if (navigator.onLine) {
      const hasOriginStop = resolveStopMatches(visibleStops, originQuery, 1).length > 0;
      const hasDestStop = resolveStopMatches(visibleStops, destinationQuery, 1).length > 0;
      const [origPlaces, destPlaces] = await Promise.all([
        !hasOriginStop && !nextOriginPin && originQuery.trim().length >= 3
          ? searchNearbyMapPlaces(originQuery, visibleStops)
          : Promise.resolve([]),
        !hasDestStop && !nextDestPin && destinationQuery.trim().length >= 3
          ? searchNearbyMapPlaces(destinationQuery, visibleStops)
          : Promise.resolve([]),
      ]);
      if (origPlaces[0]) {
        nextOriginPin = {
          label: originQuery.trim(),
          latitude: origPlaces[0].latitude,
          longitude: origPlaces[0].longitude,
          nearestStopSlug: origPlaces[0].nearestStop.slug,
        };
        setOriginPin(nextOriginPin);
      }
      if (destPlaces[0]) {
        nextDestPin = {
          label: destinationQuery.trim(),
          latitude: destPlaces[0].latitude,
          longitude: destPlaces[0].longitude,
          nearestStopSlug: destPlaces[0].nearestStop.slug,
        };
        setDestinationPin(nextDestPin);
      }
    }
    savePersistedRouteState({
      originQuery,
      destinationQuery,
      originPin: nextOriginPin,
      destinationPin: nextDestPin,
    });
    const directRoadCoordinates = await snapDirectCustomRouteIfNeeded(
      originQuery,
      destinationQuery,
      allPacks,
      nextOriginPin,
      nextDestPin,
    );
    runRouteSearch(originQuery, destinationQuery, allPacks, {
      originPin: nextOriginPin,
      destinationPin: nextDestPin,
      directRoadCoordinates,
    });
  }, [
    allPacks,
    destinationPin,
    destinationQuery,
    originPin,
    originQuery,
    runRouteSearch,
    snapDirectCustomRouteIfNeeded,
    visibleStops,
  ]);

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

  const resolveOrSynthesizeEndpointStop = useCallback(
    async (
      rawLabel: string,
      activePin: CustomEndpointPin | null,
      explicitCoords?: readonly [number, number] | null,
    ): Promise<StopZoneItem | undefined> => {
      const matched = resolveStopMatches(visibleStops, rawLabel, 1)[0];
      if (matched) {
        if (!explicitCoords) {
          return matched;
        }
        const offsetMeters = haversineDistanceMeters(
          explicitCoords[1],
          explicitCoords[0],
          matched.latitude,
          matched.longitude,
        );
        if (
          matched.name.trim().toLowerCase() === rawLabel.trim().toLowerCase() ||
          offsetMeters <= 2_200
        ) {
          return matched;
        }
      }
      const cleanLabel = rawLabel.trim();
      const slugBase = cleanLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
      if (explicitCoords) {
        return {
          slug: `user-stop-${slugBase || "place"}`,
          name: cleanLabel,
          aliases: [cleanLabel.toLowerCase()],
          zone_name: "Community Stop",
          boarding_hint: `Board along main road at ${cleanLabel}`,
          latitude: explicitCoords[1],
          longitude: explicitCoords[0],
          pack_id: "ng-nationwide",
        };
      }
      if (activePin && activePin.label.trim().toLowerCase() === cleanLabel.toLowerCase()) {
        return {
          slug: `user-stop-${slugBase || "origin"}`,
          name: cleanLabel,
          aliases: [cleanLabel.toLowerCase()],
          zone_name: "Community Stop",
          boarding_hint: `Board along main road at ${cleanLabel}`,
          latitude: activePin.latitude,
          longitude: activePin.longitude,
          pack_id: "ng-nationwide",
        };
      }
      if (navigator.onLine && cleanLabel.length >= 3) {
        const geocoded = await searchNearbyMapPlaces(cleanLabel, visibleStops);
        if (geocoded[0]) {
          if (geocoded[0].distanceToStopMeters < 220) {
            return geocoded[0].nearestStop;
          }
          return {
            slug: `user-stop-${slugBase || "place"}`,
            name: cleanLabel,
            aliases: [cleanLabel.toLowerCase(), geocoded[0].label.toLowerCase()],
            zone_name: geocoded[0].areaHint || "Community Stop",
            boarding_hint: `Board along main road at ${cleanLabel}`,
            latitude: geocoded[0].latitude,
            longitude: geocoded[0].longitude,
            pack_id: "ng-nationwide",
          };
        }
      }
      return undefined;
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
    const [resolvedOrig, resolvedDest] = await Promise.all([
      resolveOrSynthesizeEndpointStop(payload.origin_label, originPin, explicitOrigCoords),
      resolveOrSynthesizeEndpointStop(
        payload.destination_label,
        destinationPin,
        explicitDestCoords,
      ),
    ]);
    const enrichedPayload: TripSubmitInput = {
      ...payload,
      origin_longitude: payload.origin_longitude ?? resolvedOrig?.longitude,
      origin_latitude: payload.origin_latitude ?? resolvedOrig?.latitude,
      destination_longitude: payload.destination_longitude ?? resolvedDest?.longitude,
      destination_latitude: payload.destination_latitude ?? resolvedDest?.latitude,
    };
    const result = await submitTripOrQueueOffline(enrichedPayload);
    setQueuedCount((await listQueuedMutations()).length);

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

    let nextPacks = applyLocalTripToPacks(allPacks, enrichedPayload, {
      origin: resolvedOrig,
      destination: resolvedDest,
      snappedCoords,
    });
    if (!result.queuedOffline && navigator.onLine) {
      try {
        const synced = await syncCityPacksFromServer(nextPacks);
        if (synced.length > 0) {
          nextPacks = preserveLocalCommunityCorridors(synced, nextPacks);
        }
      } catch {
        // Keep locally updated packs
      }
    }
    await saveCachedPacks(nextPacks);
    setAllPacks(nextPacks);
    setOriginQuery(payload.origin_label);
    setDestinationQuery(payload.destination_label);
    setOriginPin(null);
    setDestinationPin(null);
    savePersistedRouteState({
      originQuery: payload.origin_label,
      destinationQuery: payload.destination_label,
      originPin: null,
      destinationPin: null,
    });
    setDockState((curr) => (curr === "minimized" ? "default" : curr));
    runRouteSearch(payload.origin_label, payload.destination_label, nextPacks);

    pushToast(
      result.queuedOffline
        ? "Fare saved on your phone — it will sync when you are back online."
        : `Saved ${activeCurrencySymbol}${payload.fare_amount} for ${payload.origin_label} to ${payload.destination_label}.`,
    );
  };

  const handleSaveTracedRoute = async (payload: TracedRouteSavePayload): Promise<void> => {
    const existingOrig = findNearbyOrExactStop(
      visibleStops,
      payload.originSlug,
      payload.originLabel,
      payload.originCoords,
    );
    const existingDest = findNearbyOrExactStop(
      visibleStops,
      payload.destinationSlug,
      payload.destinationLabel,
      payload.destinationCoords,
    );
    const fallbackCoords: readonly (readonly [number, number])[] =
      payload.preSnappedCoordinates.length >= 2
        ? payload.preSnappedCoordinates
        : [payload.originCoords, ...payload.waypoints, payload.destinationCoords];
    let resolvedCoords: readonly (readonly [number, number])[] = fallbackCoords;
    let pingedCount = 0;
    let targetSlug = payload.corridorSlug;
    let serverOriginSlug: string | null = null;
    let serverDestSlug: string | null = null;
    let serverPackId: string | null = null;
    let syncedToServer = false;

    if (navigator.onLine) {
      try {
        const saved = await submitTracedRouteEdit({
          corridor_slug: payload.corridorSlug,
          origin_label: payload.originLabel,
          destination_label: payload.destinationLabel,
          origin_coords: payload.originCoords,
          destination_coords: payload.destinationCoords,
          waypoints: payload.waypoints,
          snap_to_roads: payload.snapToRoads,
        });
        syncedToServer = true;
        pingedCount = saved.pinged_commuter_count;
        targetSlug = saved.corridor_slug;
        serverOriginSlug = saved.origin_slug;
        serverDestSlug = saved.destination_slug;
        serverPackId = saved.pack_id;

        if (
          isValidDirectedCoords(
            saved.coordinates,
            payload.originCoords,
            payload.destinationCoords,
          )
        ) {
          const preferClientRoadSnap =
            payload.snapToRoads &&
            payload.preSnappedCoordinates.length > saved.coordinates.length + 2;
          resolvedCoords = preferClientRoadSnap ? payload.preSnappedCoordinates : saved.coordinates;
        }
        try {
          const seenRaw = window.sessionStorage.getItem(SEEN_ROUTE_UPDATES_KEY);
          const seen = new Set(seenRaw ? (JSON.parse(seenRaw) as string[]) : []);
          seen.add(`${saved.corridor_slug}:${saved.updated_at}`);
          window.sessionStorage.setItem(SEEN_ROUTE_UPDATES_KEY, JSON.stringify([...seen]));
        } catch {
          // Ignore storage error
        }
      } catch {
        // Offline-first fallback applies local road-snapped geometry immediately
      }
    }

    const origStop =
      existingOrig ??
      synthesizeCustomStopItem(
        payload.originLabel,
        payload.originCoords,
        serverOriginSlug,
        serverPackId,
      );
    const rawDestStop =
      existingDest ??
      synthesizeCustomStopItem(
        payload.destinationLabel,
        payload.destinationCoords,
        serverDestSlug,
        serverPackId,
      );
    const destStop =
      payload.isDestinationEdited && isCommunityCustomStop(rawDestStop)
        ? {
            ...rawDestStop,
            longitude: payload.destinationCoords[0],
            latitude: payload.destinationCoords[1],
          }
        : rawDestStop;

    const updatedPacks = upsertCommunityTracedCorridor(allPacks, {
      origStop,
      destStop,
      targetSlug,
      targetPackId: serverPackId,
      coordinates: resolvedCoords,
      vehicleModes: payload.vehicleModes,
      fareMin: payload.fareMin,
      fareMax: payload.fareMax,
    });

    await saveCachedPacks(updatedPacks);
    setAllPacks(updatedPacks);

    const shouldPromoteCustomOrigin =
      Boolean(originPin) &&
      originPin!.label.trim().toLowerCase() === origStop.name.trim().toLowerCase();
    const shouldPromoteCustomDest =
      Boolean(destinationPin) &&
      destinationPin!.label.trim().toLowerCase() === destStop.name.trim().toLowerCase();
    const nextOriginPin = shouldPromoteCustomOrigin ? null : originPin;
    const nextDestPin = shouldPromoteCustomDest ? null : destinationPin;
    if (shouldPromoteCustomOrigin) {
      setOriginPin(null);
    }
    if (shouldPromoteCustomDest) {
      setDestinationPin(null);
    }
    savePersistedRouteState({
      originQuery,
      destinationQuery,
      originPin: nextOriginPin,
      destinationPin: nextDestPin,
    });

    // Compute updated itineraries synchronously so the edited route renders on the very next frame
    latestRoutingRequestIdRef.current = crypto.randomUUID();
    const nextItineraries = findOfflineItineraries(updatedPacks, originQuery, destinationQuery, {
      originPin: nextOriginPin,
      destinationPin: nextDestPin,
    });
    setItineraries(nextItineraries);
    const matchingIdx = nextItineraries.findIndex((option) =>
      option.legs.some(
        (leg) =>
          leg.legKind === "transit" &&
          leg.originSlug === origStop.slug &&
          leg.destinationSlug === destStop.slug,
      ),
    );
    setSelectedItineraryIndex(matchingIdx >= 0 ? matchingIdx : 0);

    pushToast(
      pingedCount > 0
        ? `Route line saved — pinged ${pingedCount} rider${pingedCount === 1 ? "" : "s"} in this area.`
        : syncedToServer || !navigator.onLine
          ? "Updated route line saved on map."
          : "Updated route line saved on your device.",
    );
  };

  const handleAskCommutersNearby = async (): Promise<void> => {
    setIsAskingLive(true);
    try {
      const originMatch = resolveStopMatches(visibleStops, originQuery, 1)[0];
      const destMatch = resolveStopMatches(visibleStops, destinationQuery, 1)[0];
      let effectiveOriginPin = originPin;
      let effectiveDestPin = destinationPin;
      if (navigator.onLine) {
        const [origPlaces, destPlaces] = await Promise.all([
          !originMatch && !effectiveOriginPin && originQuery.trim().length >= 3
            ? searchNearbyMapPlaces(originQuery, visibleStops)
            : Promise.resolve([]),
          !destMatch && !effectiveDestPin && destinationQuery.trim().length >= 3
            ? searchNearbyMapPlaces(destinationQuery, visibleStops)
            : Promise.resolve([]),
        ]);
        if (origPlaces[0]) {
          effectiveOriginPin = {
            label: originQuery.trim(),
            latitude: origPlaces[0].latitude,
            longitude: origPlaces[0].longitude,
            nearestStopSlug: origPlaces[0].nearestStop.slug,
          };
          setOriginPin(effectiveOriginPin);
        }
        if (destPlaces[0]) {
          effectiveDestPin = {
            label: destinationQuery.trim(),
            latitude: destPlaces[0].latitude,
            longitude: destPlaces[0].longitude,
            nearestStopSlug: destPlaces[0].nearestStop.slug,
          };
          setDestinationPin(effectiveDestPin);
        }
      }
      const originLat = effectiveOriginPin?.latitude ?? originMatch?.latitude ?? 4.86705;
      const originLon = effectiveOriginPin?.longitude ?? originMatch?.longitude ?? 6.9985;
      const destLat = effectiveDestPin?.latitude ?? destMatch?.latitude ?? 4.815535;
      const destLon = effectiveDestPin?.longitude ?? destMatch?.longitude ?? 7.009962;
      const packId =
        effectiveOriginPin || effectiveDestPin
          ? "ng-nationwide"
          : (originMatch?.pack_id ?? allPacks[0]?.pack_id ?? "ng-nationwide");
      const created = await askLiveFareQuestion({
        pack_id: packId,
        origin_label: effectiveOriginPin
          ? originQuery.trim()
          : (originMatch?.name ?? originQuery.trim()),
        destination_label: effectiveDestPin
          ? destinationQuery.trim()
          : (destMatch?.name ?? destinationQuery.trim()),
        origin_latitude: originLat,
        origin_longitude: originLon,
        destination_latitude: destLat,
        destination_longitude: destLon,
        target_zone_slugs: [
          effectiveOriginPin?.nearestStopSlug ?? originMatch?.slug,
          effectiveDestPin?.nearestStopSlug ?? destMatch?.slug,
        ].filter((entry): entry is string => Boolean(entry)),
      });
      setLiveQuestion(created);
      savePersistedQuestionState(created);
      try {
        window.localStorage.setItem(OWN_QUESTION_ID_KEY, created.question_id);
      } catch {
        // Ignore storage error
      }
      savePersistedRouteState({
        originQuery,
        destinationQuery,
        originPin: effectiveOriginPin,
        destinationPin: effectiveDestPin,
      });
      maybeCelebrateQuestionAnswer(created);
      pushToast(
        created.dispatched_count > 0
          ? `Asked ${created.dispatched_count} people near this route.`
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
      let workingPacks = allPacks;
      if (navigator.onLine) {
        try {
          const synced = await syncCityPacksFromServer(workingPacks);
          if (synced.length > 0) {
            workingPacks = preserveLocalCommunityCorridors(synced, workingPacks);
          }
        } catch {
          // Fall back to local pack update
        }
      }
      const allKnownStops = workingPacks.flatMap((pack) => pack.stops);
      const origStop = resolveStopMatches(allKnownStops, originLabel, 1)[0];
      const destStop = resolveStopMatches(allKnownStops, destinationLabel, 1)[0];
      if (!origStop || !destStop) {
        if (workingPacks !== allPacks) {
          await saveCachedPacks(workingPacks);
          setAllPacks(workingPacks);
        }
        return;
      }
      let touched = false;
      const updated = workingPacks.map((pack) => ({
        ...pack,
        corridors: pack.corridors.map((corr) => {
          if (corr.origin_slug === origStop.slug && corr.destination_slug === destStop.slug) {
            touched = true;
            return {
              ...corr,
              off_peak_fare_min: summary.p25_fare,
              off_peak_fare_max: summary.median_fare,
              peak_fare_min: summary.median_fare,
              peak_fare_max: Math.max(summary.median_fare, summary.p75_fare),
              verification_status:
                corr.verification_status === "community_traced"
                  ? "community_traced"
                  : "crowdsourced",
            };
          }
          return corr;
        }),
      }));
      if (touched || workingPacks !== allPacks) {
        await saveCachedPacks(updated);
        setAllPacks(updated);
        runRouteSearch(originQuery, destinationQuery, updated, { originPin, destinationPin });
      }
    },
    [allPacks, destinationPin, destinationQuery, originPin, originQuery, runRouteSearch],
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
      setCommunityQuestions((curr) => curr.filter((q) => q.question_id !== targetId));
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
    const result = await submitSurveyAnswerOrQueue(targetId, payload);
    setPendingSurveys((current) => current.filter((item) => item.dispatch_id !== targetId));
    setQueuedCount((await listQueuedMutations()).length);
    pushToast(
      result.queuedOffline
        ? "Your answer was saved offline and will sync shortly."
        : payload.is_skipped
          ? "Question skipped."
          : "Thanks — your fare report helped update this route.",
    );
  };

  const handleUpdatePreferences = async (nextPrefs: UserPreferences): Promise<void> => {
    setPreferences(nextPrefs);
    await saveUserPreferences(nextPrefs);
    if (navigator.onLine) {
      try {
        let coarseCells: string[] | undefined;
        try {
          const fix = await bridge.requestCurrentLocation();
          coarseCells = [latLngToCell(fix.latitude, fix.longitude, 8)];
        } catch {
          coarseCells = undefined;
        }
        await syncDevicePresence(nextPrefs, coarseCells);
      } catch {
        // Local preferences still persist offline.
      }
    }
  };

  const handleEnablePush = async (): Promise<void> => {
    try {
      const vapidKey = await fetchVapidPublicKey();
      const subscription = await bridge.subscribeWebPush(vapidKey);
      if (!subscription) {
        pushToast("Notifications were not allowed in your browser.");
        return;
      }
      const nextPrefs = { ...preferences, isPushEnabled: true };
      setPreferences(nextPrefs);
      await saveUserPreferences(nextPrefs);
      await syncDevicePresence(nextPrefs, undefined, subscription);
      pushToast("Notifications turned on for your travel areas.");
    } catch {
      pushToast("Notifications require a running Wayfare server on localhost or HTTPS.");
    }
  };

  const handleSyncPacks = async (): Promise<void> => {
    try {
      const refreshed = await syncCityPacksFromServer(allPacks);
      if (refreshed.length > 0) {
        const mergedPacks = preserveLocalCommunityCorridors(refreshed, allPacks);
        await saveCachedPacks(mergedPacks);
        setAllPacks(mergedPacks);
        runRouteSearch(originQuery, destinationQuery, mergedPacks, { originPin, destinationPin });
        pushToast("Offline routes and fares updated.");
      }
    } catch {
      pushToast("Offline — using routes saved on your device.");
    }
  };

  const openShareFareModal = useCallback(
    (prefillOrigin?: string, prefillDestination?: string) => {
      const resolvePinOrStopCoords = (
        labelText: string | undefined,
        activePin: CustomEndpointPin | null,
      ): readonly [number, number] | null => {
        if (!labelText || !labelText.trim()) {
          return null;
        }
        const cleaned = labelText.trim().toLowerCase();
        if (activePin && activePin.label.trim().toLowerCase() === cleaned) {
          return [activePin.longitude, activePin.latitude];
        }
        const stop = resolveStopMatches(visibleStops, labelText, 1)[0];
        if (stop && stop.name.trim().toLowerCase() === cleaned) {
          return [stop.longitude, stop.latitude];
        }
        return null;
      };
      setShareOpenRequest({
        nonce: Date.now(),
        origin: prefillOrigin,
        destination: prefillDestination,
        originCoords: resolvePinOrStopCoords(prefillOrigin, originPin),
        destinationCoords: resolvePinOrStopCoords(prefillDestination, destinationPin),
      });
    },
    [destinationPin, originPin, visibleStops],
  );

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

  const activeItinerary = itineraries[selectedItineraryIndex] ?? null;
  const activeSheetHeight =
    dragSheetHeightPx !== null ? `${dragSheetHeightPx}px` : DOCK_HEIGHT_BY_STATE[dockState];
  const hideDockBody =
    isDockMinimized && (dragSheetHeightPx === null || dragSheetHeightPx <= MINIMIZED_SHEET_PX + 24);

  const compactOrigin = shortenEndpointLabel(originQuery);
  const compactDestination = shortenEndpointLabel(destinationQuery);
  const compactFareBadge = activeItinerary
    ? activeItinerary.totalFareMax <= 0
      ? "No fare set"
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

  const firstPendingPrompt: PendingSurveyItem | SurveyPromptTarget | null =
    pendingSurveys[0] ??
    (communityQuestions[0]
      ? {
          id: communityQuestions[0].question_id,
          targetKind: "question",
          origin_label: communityQuestions[0].origin_label,
          destination_label: communityQuestions[0].destination_label,
        }
      : null);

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
          onPickOrigin={(stopName) => {
            setDockState((curr) => (curr === "minimized" ? "default" : curr));
            handleApplyQuickRoute(stopName, destinationQuery);
          }}
          onPickDestination={(stopName) => {
            setDockState((curr) => (curr === "minimized" ? "default" : curr));
            handleApplyQuickRoute(originQuery, stopName);
          }}
          onLocateNearestStop={(nearest) =>
            pushToast(`Nearest stop: ${nearest.name} (${nearest.zone_name})`)
          }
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
                  Can you help a rider nearby?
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
            stops={visibleStops}
            originQuery={originQuery}
            destinationQuery={destinationQuery}
            onOriginChange={handleOriginChange}
            onDestinationChange={handleDestinationChange}
            onSearch={() => {
              void handleSearchWithLiveFallback();
            }}
            onApplyQuickRoute={handleApplyQuickRoute}
            onOpenShareFare={openShareFareModal}
            itineraries={itineraries}
            selectedItineraryIndex={selectedItineraryIndex}
            onSelectItinerary={setSelectedItineraryIndex}
            currencySymbol={activeCurrencySymbol}
            isOnline={isOnline}
            liveQuestion={liveQuestion}
            isOwnLiveQuestion={isOwnLiveQuestion}
            isAskingLive={isAskingLive}
            onAskCommutersNearby={handleAskCommutersNearby}
            onRefreshQuestion={handleRefreshQuestion}
            onDismissQuestion={handleDismissLiveQuestion}
            onAnswerLiveQuestion={(q) =>
              setActiveSurvey({
                id: q.question_id,
                targetKind: "question",
                origin_label: q.origin_label,
                destination_label: q.destination_label,
              })
            }
          />

          <OpenSourceCard isOnline={isOnline} />
        </div>
      </main>

      <AssistiveOrb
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
        queuedMutationCount={queuedCount}
        onUpdatePreferences={handleUpdatePreferences}
        onEnablePush={handleEnablePush}
        onSyncPacks={handleSyncPacks}
        onSimulateMotion={() => triggerSimulatedMotion(true)}
      />

      <ConfettiPop burstKey={confettiBurstKey} />
      <ToastRegion toasts={toasts} onDismiss={dismissToast} onClearAll={clearAllToasts} />
    </div>
  );
}

function isCommunityCustomStop(stop: StopZoneItem): boolean {
  return stop.slug.startsWith("user-stop-") || stop.slug.startsWith("local-stop-");
}

function findNearbyOrExactStop(
  stops: readonly StopZoneItem[],
  slug: string,
  label: string,
  coords: readonly [number, number],
): StopZoneItem | undefined {
  const bySlug = stops.find((stop) => stop.slug === slug);
  if (bySlug) {
    return bySlug;
  }
  const candidate = resolveStopMatches(stops, label, 1)[0];
  if (!candidate) {
    return undefined;
  }
  if (candidate.name.trim().toLowerCase() === label.trim().toLowerCase()) {
    return candidate;
  }
  const offsetMeters = haversineDistanceMeters(
    coords[1],
    coords[0],
    candidate.latitude,
    candidate.longitude,
  );
  return offsetMeters <= 2_200 ? candidate : undefined;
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
    .slice(0, 48);
  return {
    slug: preferredSlug || `user-stop-${slugTail || "place"}`,
    name: cleaned,
    aliases: [cleaned.toLowerCase()],
    zone_name: "Community Stop",
    boarding_hint: `Board along main road at ${cleaned}`,
    latitude: coords[1],
    longitude: coords[0],
    pack_id: preferredPackId || "ng-nationwide",
  };
}

function upgradeCachedPacksIfOutdated(
  cachedPacks: readonly CompiledCityPack[],
  bundledPacks: readonly CompiledCityPack[],
): readonly CompiledCityPack[] {
  if (cachedPacks.length === 0) {
    return [...bundledPacks];
  }
  const cachedById = new Map(cachedPacks.map((pack) => [pack.pack_id, pack]));
  let didUpgrade = false;
  const merged = bundledPacks.map((bundled) => {
    const cached = cachedById.get(bundled.pack_id);
    if (!cached) {
      didUpgrade = true;
      return bundled;
    }
    if (cached.version !== bundled.version) {
      didUpgrade = true;
      const localStops = cached.stops.filter(isCommunityCustomStop);
      const bundledStopSlugs = new Set(bundled.stops.map((stop) => stop.slug));
      const localCorridors = cached.corridors.filter(
        (corr) =>
          corr.slug.startsWith("local-") ||
          corr.verification_status === "community_traced" ||
          (corr.verification_status === "crowdsourced" && corr.peak_fare_max > 0),
      );
      const localKeys = new Set(
        localCorridors.map((corr) => `${corr.origin_slug}->${corr.destination_slug}`),
      );
      return {
        ...bundled,
        stops: [
          ...bundled.stops,
          ...localStops.filter((stop) => !bundledStopSlugs.has(stop.slug)),
        ],
        corridors: [
          ...bundled.corridors.filter(
            (corr) => !localKeys.has(`${corr.origin_slug}->${corr.destination_slug}`),
          ),
          ...localCorridors,
        ],
      };
    }
    return cached;
  });
  return didUpgrade ? merged : cachedPacks;
}

function isValidDirectedCoords(
  coordinates: readonly (readonly [number, number])[],
  expectedOriginCoords: readonly [number, number],
  expectedDestCoords: readonly [number, number],
): boolean {
  if (coordinates.length < 2) {
    return false;
  }
  const first = coordinates[0]!;
  const last = coordinates[coordinates.length - 1]!;
  if (
    haversineDistanceMeters(expectedOriginCoords[1], expectedOriginCoords[0], first[1], first[0]) >
    350
  ) {
    return false;
  }
  if (
    haversineDistanceMeters(expectedDestCoords[1], expectedDestCoords[0], last[1], last[0]) > 350
  ) {
    return false;
  }
  return true;
}

function upsertCommunityTracedCorridor(
  packs: readonly CompiledCityPack[],
  params: {
    readonly origStop: CompiledCityPack["stops"][number] | undefined;
    readonly destStop: CompiledCityPack["stops"][number] | undefined;
    readonly targetSlug: string | null;
    readonly targetPackId?: string | null;
    readonly coordinates: readonly (readonly [number, number])[];
    readonly vehicleModes: readonly string[];
    readonly fareMin: number;
    readonly fareMax: number;
  },
): CompiledCityPack[] {
  const {
    origStop,
    destStop,
    targetSlug,
    targetPackId: explicitPackId,
    coordinates,
    vehicleModes,
    fareMin,
    fareMax,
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
          };
        }
        return corr;
      }),
    };
  });

  if (updatedExisting) {
    return mapped;
  }

  const validModes = vehicleModes.filter(
    (mode): mode is CorridorItem["vehicle_modes"][number] =>
      mode === "bus" ||
      mode === "minibus" ||
      mode === "keke" ||
      mode === "shared_cab" ||
      mode === "okada" ||
      mode === "intercity_sienna",
  );
  const resolvedSlug =
    targetSlug && !packs.some((p) => p.corridors.some((c) => c.slug === targetSlug))
      ? targetSlug
      : `traced-${origStop.slug}-to-${destStop.slug}`;

  const safeFareMin = fareMin > 0 ? fareMin : 0;
  const safeFareMax = fareMax > 0 ? Math.max(safeFareMin, fareMax) : safeFareMin;

  const newCorridor: CorridorItem = {
    slug: resolvedSlug,
    origin_slug: origStop.slug,
    destination_slug: destStop.slug,
    callout_label: "",
    vehicle_modes: validModes.length > 0 ? validModes : ["bus"],
    coordinates,
    off_peak_fare_min: safeFareMin,
    off_peak_fare_max: safeFareMax,
    peak_fare_min: safeFareMin,
    peak_fare_max: safeFareMax,
    headway_minutes: 10,
    estimated_minutes: estMins,
    verification_status: "community_traced",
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

function preserveLocalCommunityCorridors(
  serverPacks: readonly CompiledCityPack[],
  localPacks: readonly CompiledCityPack[],
): CompiledCityPack[] {
  const localById = new Map(localPacks.map((pack) => [pack.pack_id, pack]));
  return serverPacks.map((serverPack) => {
    const localPack = localById.get(serverPack.pack_id);
    if (!localPack) {
      return serverPack;
    }
    const localStops = localPack.stops.filter(isCommunityCustomStop);
    const serverStopSlugs = new Set(serverPack.stops.map((stop) => stop.slug));
    const localEdits = localPack.corridors.filter(
      (corr) =>
        corr.slug.startsWith("local-") ||
        corr.verification_status === "community_traced" ||
        (corr.verification_status === "crowdsourced" && corr.peak_fare_max > 0),
    );
    if (localEdits.length === 0 && localStops.length === 0) {
      return serverPack;
    }
    const serverResolvedPairs = new Set(
      serverPack.corridors
        .filter(
          (corr) =>
            corr.verification_status === "community_traced" ||
            (corr.verification_status !== "seeded" && corr.peak_fare_max > 0),
        )
        .map((corr) => `${corr.origin_slug}->${corr.destination_slug}`),
    );
    const missingLocalEdits = localEdits.filter(
      (corr) => !serverResolvedPairs.has(`${corr.origin_slug}->${corr.destination_slug}`),
    );
    if (missingLocalEdits.length === 0 && localStops.length === 0) {
      return serverPack;
    }
    const overridePairs = new Set(
      missingLocalEdits.map((corr) => `${corr.origin_slug}->${corr.destination_slug}`),
    );
    return {
      ...serverPack,
      stops: [
        ...serverPack.stops,
        ...localStops.filter((stop) => !serverStopSlugs.has(stop.slug)),
      ],
      corridors: [
        ...serverPack.corridors.filter(
          (corr) => !overridePairs.has(`${corr.origin_slug}->${corr.destination_slug}`),
        ),
        ...missingLocalEdits,
      ],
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
