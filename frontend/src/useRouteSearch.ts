import { useEffect, useMemo, useRef, useState } from "react";
import { fareEndpoints, resolveSearchPins } from "./api/route_endpoints";
import { MAX_OFFSET_METERS, snapWaypointsToStreets, type LonLatPair, type RoadPreview } from "./api/road_snapper";
import { MAX_PIN_WALK_METERS } from "./domain/offline_graph";
import { findOfflineItineraries, haversineDistanceMeters, type CustomEndpointPin } from "./domain/offline_router";
import type { NigeriaStateMeta } from "./packs/nigeria_states";
import { loadLastRoute, saveLastRoute, type RouteSelection } from "./storage/route_selection";
import type { CompiledCityPack, ItineraryResult, StopZoneItem } from "./types";
import type { RoutingWorkerRequest, RoutingWorkerResponse } from "./workers/routing.worker";

const PIN_PREVIEW_DELAY_MS = 120;

type SearchStatus = "editing" | "searching" | "complete";
interface SearchIntent {
  readonly route: RouteSelection;
  readonly phase: "editing" | "resolving" | "routing";
  readonly hint?: string;
}
interface CompletedSearch {
  readonly intent: SearchIntent;
  readonly itinerary: ItineraryResult | null;
  readonly packs: readonly CompiledCityPack[];
  readonly roadHint?: string;
}

export function useRouteSearch(
  packs: readonly CompiledCityPack[], stops: readonly StopZoneItem[], region?: NigeriaStateMeta,
) {
  const [intent, setIntent] = useState<SearchIntent>(() => ({ route: loadLastRoute(), phase: "routing" }));
  const latest = useRef(intent);
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), []);
  const completed = useItinerary(intent, packs, stops);
  const route = intent.route;
  const itinerary = completed?.itinerary ?? null;
  const searchStatus: SearchStatus = intent.phase === "editing" ? "editing" : completed ? "complete" : "searching";
  const targets = useMemo(
    () => completed ? fareEndpoints(route, stops, itinerary) : null,
    [route, stops, completed, itinerary],
  );

  function change(next: RouteSelection, phase: SearchIntent["phase"], hint?: string): void {
    lookup.current?.abort();
    const isPair = next.originQuery.trim() && next.destinationQuery.trim();
    latest.current = { route: next, phase: isPair ? phase : "editing", hint };
    setIntent(latest.current);
    if (latest.current.phase === "routing" && !hint) saveLastRoute(next);
  }

  async function search(): Promise<void> {
    change(route, "resolving");
    const controller = new AbortController();
    lookup.current = controller;
    const resolved = await resolveSearchPins(route, stops, controller.signal, region);
    if (!controller.signal.aborted) change(resolved.route, "routing", resolved.hint);
  }

  function changeOrigin(originQuery: string, originPin: CustomEndpointPin | null = null, submit = false): void {
    change({ ...route, originQuery, originPin }, originPin || submit ? "routing" : "editing");
  }

  function changeDestination(destinationQuery: string, destinationPin: CustomEndpointPin | null = null, submit = false): void {
    change({ ...route, destinationQuery, destinationPin }, destinationPin || submit ? "routing" : "editing");
  }

  function applyQuickRoute(originQuery: string, destinationQuery: string): void {
    change({ originQuery, destinationQuery, originPin: null, destinationPin: null }, "routing");
  }

  function swap(): void {
    change({
      originQuery: route.destinationQuery, originPin: route.destinationPin,
      destinationQuery: route.originQuery, destinationPin: route.originPin,
    }, "routing");
  }

  return {
    route, itinerary, searchStatus, targets, search, swap, changeOrigin, changeDestination, applyQuickRoute,
    searchHint: intent.hint ?? completed?.roadHint,
    isCurrent: () => latest.current === intent,
    replaceRoute: (next: RouteSelection) => change(next, "routing"),
  };
}

function useItinerary(
  intent: SearchIntent, packs: readonly CompiledCityPack[], stops: readonly StopZoneItem[],
): CompletedSearch | null {
  const [completed, setCompleted] = useState<CompletedSearch | null>(null);
  const worker = useRef<Worker | null>(null);
  useEffect(() => {
    if (typeof Worker === "undefined") return;
    try {
      worker.current = new Worker(new URL("./workers/routing.worker.ts", import.meta.url), { type: "module" });
    } catch {
      return; // Some browsers restrict worker creation; use the same router on the main thread.
    }
    return () => { worker.current?.terminate(); worker.current = null; };
  }, []);

  useEffect(() => {
    if (intent.phase !== "routing") return;
    const controller = new AbortController();
    const { signal } = controller;
    // The worker and the network may finish in either order, including on a cache hit.
    let itinerary: ItineraryResult | null | undefined;
    let roadHint: string | undefined;
    function publish(): void {
      if (!signal.aborted && itinerary !== undefined) setCompleted({ intent, packs, itinerary, roadHint });
    }
    const dispatch = createDispatcher(worker.current, intent.route, packs, signal, (result) => {
      itinerary = result;
      publish();
    });
    dispatch();
    const pins = !intent.hint && pinnedWaypoints(intent.route, stops);
    if (!pins) return () => controller.abort();
    const timer = window.setTimeout(async () => {
      const preview = await snapWaypointsToStreets(pins, signal);
      if (signal.aborted) return;
      if (preview.didSnap) return dispatch(preview.coordinates);
      roadHint = roadPreviewHint(preview);
      if (roadHint) publish();
    }, PIN_PREVIEW_DELAY_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [intent, packs, stops]);

  // Never render the previous card, even during the render before effect cleanup.
  return completed?.intent === intent && completed.packs === packs ? completed : null;
}

function createDispatcher(
  worker: Worker | null, route: RouteSelection, packs: readonly CompiledCityPack[],
  signal: AbortSignal, publish: (itinerary: ItineraryResult | null) => void,
) {
  let pending: RoutingWorkerRequest | null = null;
  function runLocally(): void {
    if (!pending || signal.aborted) return;
    const { originQuery, destinationQuery, customEndpoints } = pending;
    pending = null;
    publish(findOfflineItineraries(packs, originQuery, destinationQuery, customEndpoints)[0] ?? null);
  }
  worker?.addEventListener("message", (event: MessageEvent<RoutingWorkerResponse>) => {
    if (event.data.requestId !== pending?.requestId) return;
    pending = null;
    publish(event.data.itineraries[0] ?? null);
  }, { signal });
  worker?.addEventListener("error", runLocally, { signal });

  return (directRoadCoordinates?: readonly LonLatPair[]): void => {
    if (signal.aborted) return;
    const { originQuery, destinationQuery, originPin, destinationPin } = route;
    pending = {
      requestId: crypto.randomUUID(), packs, originQuery, destinationQuery,
      customEndpoints: { originPin, destinationPin, directRoadCoordinates },
    };
    if (worker) worker.postMessage(pending);
    else runLocally();
  };
}

function pinnedWaypoints(route: RouteSelection, stops: readonly StopZoneItem[]): readonly LonLatPair[] | undefined {
  if (!navigator.onLine || ![route.originPin, route.destinationPin].some((pin) => pin && !pin.stopSlug)) return;
  const { origin, destination } = fareEndpoints(route, stops, null);
  if (!origin.coordinates || !destination.coordinates) return;
  const [startLon, startLat] = origin.coordinates;
  const [endLon, endLat] = destination.coordinates;
  if (haversineDistanceMeters(startLat, startLon, endLat, endLon) <= MAX_PIN_WALK_METERS) return;
  return [origin.coordinates, destination.coordinates];
}

function roadPreviewHint(preview: RoadPreview): string | undefined {
  if (preview.failureReason === "no_route") {
    return "No driving route was found between these pins. Check both entrances on Street Map.";
  }
  if (preview.failureReason !== "no_segment") return;
  const pin = ["your starting pin", "your destination pin"][preview.unmatchedWaypoint ?? -1] ?? "one of your pins";
  return `No drivable road was found within ${MAX_OFFSET_METERS} m of ${pin}. Choose a nearby road or entrance on Street Map.`;
}
