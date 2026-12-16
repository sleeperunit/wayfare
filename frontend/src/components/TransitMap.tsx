import { useEffect, useMemo, useRef, useState } from "react";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import { snapWaypointsToStreets } from "../api/road_snapper";
import type { GeoFix } from "../bridge/device_bridge";
import { formatGeolocationError } from "../bridge/web_device_bridge";
import { haversineDistanceMeters } from "../domain/offline_router";
import {
  NATIONWIDE_PRIMARY_HUB_SLUGS,
  NIGERIA_STATES,
} from "../packs/nigeria_states";
import type { CompiledCityPack, ItineraryResult, StopZoneItem } from "../types";
import { DissolveInput } from "./DissolveInput";
import {
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconLocate,
  IconMinus,
  IconPlus,
} from "./Icons";

export type MapRegionFocus = string;

export interface TracedRouteSavePayload {
  readonly corridorSlug: string | null;
  readonly originSlug: string;
  readonly destinationSlug: string;
  readonly originLabel: string;
  readonly destinationLabel: string;
  readonly originCoords: readonly [number, number];
  readonly destinationCoords: readonly [number, number];
  readonly isDestinationEdited?: boolean;
  readonly waypoints: readonly (readonly [number, number])[];
  readonly preSnappedCoordinates: readonly (readonly [number, number])[];
  readonly snapToRoads: boolean;
  readonly vehicleModes: readonly string[];
  readonly fareMin: number;
  readonly fareMax: number;
}

interface TransitMapProps {
  readonly packs: readonly CompiledCityPack[];
  readonly activeItinerary: ItineraryResult | null;
  readonly isOnline: boolean;
  readonly isDockMinimized?: boolean;
  readonly onRequestMinimizeDock?: (reason: "trace" | "inspect") => void;
  readonly onPickOrigin?: (stopName: string) => void;
  readonly onPickDestination?: (stopName: string) => void;
  readonly onLocateNearestStop?: (stop: StopZoneItem) => void;
  readonly onRequestLocation?: () => Promise<GeoFix>;
  readonly onLocationError?: (message: string) => void;
  readonly onSaveTracedRoute?: (payload: TracedRouteSavePayload) => Promise<void>;
}

const PUBLIC_VECTOR_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

const MAJOR_HUB_SLUGS = new Set([
  ...NATIONWIDE_PRIMARY_HUB_SLUGS,
  "rumuokoro",
  "waterlines",
  "choba-uniport",
  "oil-mill",
  "mile-1-park",
  "eleme-junction",
  "garrison",
  "rumuola",
  "oyigbo",
  "isi-gate",
  "umudike-mouau",
  "ohiya-park",
  "world-bank",
  "okpara-square",
  "ubakala",
  "ariaria-junction",
  "osisioma-junction",
  "lagos-lekki-ajah",
  "lagos-yaba-cms",
  "lagos-ikeja-along",
  "lagos-ojota-berger",
  "abuja-nyanya-mararaba",
  "abuja-kubwa-junction",
  "abuja-gwagwalada",
]);

const INTERCITY_TRUNK_SLUGS = new Set([
  "waterlines",
  "rumuokoro",
  "oil-mill",
  "eleme-junction",
  "oyigbo",
  "ariaria-junction",
  "osisioma-junction",
  "ubakala",
  "ohiya-park",
  "isi-gate",
  "umudike-mouau",
]);

let isPmtilesRegistered = false;
let isWorkerConfigured = false;

interface GeoBounds {
  readonly minLon: number;
  readonly maxLon: number;
  readonly minLat: number;
  readonly maxLat: number;
}

export function TransitMap({
  packs,
  activeItinerary,
  isOnline,
  isDockMinimized = false,
  onRequestMinimizeDock,
  onPickOrigin,
  onPickDestination,
  onLocateNearestStop,
  onRequestLocation,
  onLocationError,
  onSaveTracedRoute,
}: TransitMapProps) {
  const [viewMode, setViewMode] = useState<"schematic" | "vector">("schematic");
  const [regionFocus, setRegionFocus] = useState<MapRegionFocus>("active");
  const [isRegionMenuOpen, setIsRegionMenuOpen] = useState(false);
  const [regionFilter, setRegionFilter] = useState("");
  const regionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const regionMenuRef = useRef<HTMLDivElement | null>(null);
  const [inspectedStop, setInspectedStop] = useState<StopZoneItem | null>(null);
  const [isDesktopStage, setIsDesktopStage] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 960 : true,
  );
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>(() => {
    if (typeof window === "undefined") {
      return { width: 1200, height: 760 };
    }
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    return {
      width: Math.max(280, vw),
      height: Math.max(220, vw >= 960 ? vh : Math.round(vh * 0.54)),
    };
  });
  const [mapFailed, setMapFailed] = useState(false);
  const [isVectorReady, setIsVectorReady] = useState(false);
  const [isLocating, setIsLocating] = useState(false);
  const [isTracingRoute, setIsTracingRoute] = useState(false);
  const [editableLegIndex, setEditableLegIndex] = useState(0);
  const [tracedWaypoints, setTracedWaypoints] = useState<(readonly [number, number])[]>([]);
  const [editedDestCoord, setEditedDestCoord] = useState<readonly [number, number] | null>(null);
  const [isMovingDestination, setIsMovingDestination] = useState(false);
  const [snappedDraftCoords, setSnappedDraftCoords] = useState<
    readonly (readonly [number, number])[] | null
  >(null);
  const [isSnappingPreview, setIsSnappingPreview] = useState(false);
  const [snapTraceToRoads, setSnapTraceToRoads] = useState(true);
  const [isSavingTrace, setIsSavingTrace] = useState(false);
  const [camera, setCamera] = useState<{ zoom: number; panX: number; panY: number }>({
    zoom: 1,
    panX: 0,
    panY: 0,
  });

  const isTracingRef = useRef(isTracingRoute);
  isTracingRef.current = isTracingRoute;
  const isMovingDestRef = useRef(isMovingDestination);
  isMovingDestRef.current = isMovingDestination;
  const isDraggingDestMapRef = useRef(false);
  const isDraggingDestSvgRef = useRef(false);
  const onRequestMinimizeRef = useRef(onRequestMinimizeDock);
  onRequestMinimizeRef.current = onRequestMinimizeDock;
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const svgElementRef = useRef<SVGSVGElement | null>(null);

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapInstanceRef = useRef<MapLibreMap | null>(null);
  const svgPanRef = useRef<{
    startX: number;
    startY: number;
    basePanX: number;
    basePanY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    const syncViewport = (): void => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      setIsDesktopStage(vw >= 960);
      const wrap = canvasWrapRef.current;
      if (wrap) {
        const rect = wrap.getBoundingClientRect();
        if (rect.width >= 120 && rect.height >= 120) {
          setCanvasSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
        }
      }
      mapInstanceRef.current?.resize();
    };

    syncViewport();
    window.addEventListener("resize", syncViewport);
    const wrapEl = canvasWrapRef.current;
    const observer =
      typeof ResizeObserver !== "undefined" && wrapEl
        ? new ResizeObserver((entries) => {
            const box = entries[0]?.contentRect;
            if (box && box.width >= 120 && box.height >= 120) {
              setCanvasSize({ width: Math.round(box.width), height: Math.round(box.height) });
              mapInstanceRef.current?.resize();
            }
          })
        : null;
    if (observer && wrapEl) {
      observer.observe(wrapEl);
    }
    return () => {
      window.removeEventListener("resize", syncViewport);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!isRegionMenuOpen) {
      return;
    }
    const handlePointerDown = (ptrEvt: PointerEvent): void => {
      const target = ptrEvt.target as Node | null;
      if (
        target &&
        !regionMenuRef.current?.contains(target) &&
        !regionTriggerRef.current?.contains(target)
      ) {
        setIsRegionMenuOpen(false);
      }
    };
    const handleKeyDown = (keyEvt: KeyboardEvent): void => {
      if (keyEvt.key === "Escape") {
        setIsRegionMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isRegionMenuOpen]);

  // Automatically focus camera on the active itinerary's region and reset diagram pan/zoom
  useEffect(() => {
    setCamera({ zoom: 1, panX: 0, panY: 0 });
    if (!activeItinerary || activeItinerary.legs.length === 0) {
      return;
    }
    setRegionFocus("active");
  }, [activeItinerary]);

  const allStops = useMemo(() => {
    const unique = new Map<string, StopZoneItem>();
    for (const pack of packs) {
      for (const stop of pack.stops) {
        const existing = unique.get(stop.slug);
        if (!existing) {
          unique.set(stop.slug, { ...stop, pack_id: pack.pack_id });
        } else {
          const mergedAliases = Array.from(new Set([...existing.aliases, ...stop.aliases]));
          unique.set(stop.slug, { ...existing, aliases: mergedAliases });
        }
      }
    }
    const legs = activeItinerary?.legs ?? [];
    const firstLeg = legs[0];
    const lastLeg = legs[legs.length - 1];
    if (firstLeg && firstLeg.coordinates[0] && !unique.has(firstLeg.originSlug)) {
      const [origLon, origLat] = firstLeg.coordinates[0];
      unique.set(firstLeg.originSlug, {
        slug: firstLeg.originSlug,
        name: firstLeg.originName,
        aliases: [],
        zone_name: "Pinned Start",
        boarding_hint: firstLeg.boardingHint,
        longitude: origLon,
        latitude: origLat,
      });
    }
    if (lastLeg) {
      const savedLastCoord = lastLeg.coordinates[lastLeg.coordinates.length - 1];
      const effectiveDest = isTracingRoute && editedDestCoord ? editedDestCoord : savedLastCoord;
      if (effectiveDest) {
        const existingDest = unique.get(lastLeg.destinationSlug);
        if (existingDest) {
          unique.set(lastLeg.destinationSlug, {
            ...existingDest,
            longitude: effectiveDest[0],
            latitude: effectiveDest[1],
          });
        } else {
          unique.set(lastLeg.destinationSlug, {
            slug: lastLeg.destinationSlug,
            name: lastLeg.destinationName,
            aliases: [],
            zone_name: "Pinned Destination",
            boarding_hint: `Drop-off at ${lastLeg.destinationName}`,
            longitude: effectiveDest[0],
            latitude: effectiveDest[1],
          });
        }
      }
    }
    return Array.from(unique.values());
  }, [activeItinerary, editedDestCoord, isTracingRoute, packs]);

  const allStopsRef = useRef(allStops);
  allStopsRef.current = allStops;

  const allCorridors = useMemo(() => packs.flatMap((pack) => pack.corridors), [packs]);

  const activeRouteStopSlugs = useMemo(() => {
    const slugs = new Set<string>();
    for (const leg of activeItinerary?.legs ?? []) {
      slugs.add(leg.originSlug);
      slugs.add(leg.destinationSlug);
    }
    return slugs;
  }, [activeItinerary]);

  const focusedGraph = useMemo(() => {
    if (regionFocus === "nigeria") {
      const stops = allStops.filter(
        (stop) =>
          NATIONWIDE_PRIMARY_HUB_SLUGS.has(stop.slug) || activeRouteStopSlugs.has(stop.slug),
      );
      const corridors = packs
        .filter(
          (pack) =>
            pack.pack_id === "ng-nationwide" || pack.pack_id === "ng-rivers-abia-corridor",
        )
        .flatMap((pack) => pack.corridors);
      return { stops, corridors };
    }

    if (regionFocus === "rivers-abia") {
      const stops = allStops.filter(
        (stop) => INTERCITY_TRUNK_SLUGS.has(stop.slug) || activeRouteStopSlugs.has(stop.slug),
      );
      const corridors = packs
        .filter((pack) => pack.pack_id === "ng-rivers-abia-corridor")
        .flatMap((pack) => pack.corridors);
      return { stops, corridors };
    }

    const selectedState = NIGERIA_STATES.find((state) => state.code === regionFocus);
    if (selectedState) {
      if (selectedState.code === "rivers") {
        const phStops = allStops.filter((stop) => stop.latitude < 5.05 && stop.longitude > 6.8);
        const phSlugs = new Set(phStops.map((stop) => stop.slug));
        const phCorridors = allCorridors.filter(
          (corr) => phSlugs.has(corr.origin_slug) && phSlugs.has(corr.destination_slug),
        );
        return { stops: phStops, corridors: phCorridors };
      }
      if (selectedState.code === "abia") {
        const abiaStops = allStops.filter(
          (stop) =>
            stop.latitude > 5.08 &&
            stop.latitude < 5.65 &&
            stop.longitude > 7.25 &&
            stop.longitude < 7.65,
        );
        const abiaSlugs = new Set(abiaStops.map((stop) => stop.slug));
        const abiaCorridors = allCorridors.filter(
          (corr) => abiaSlugs.has(corr.origin_slug) && abiaSlugs.has(corr.destination_slug),
        );
        return { stops: abiaStops, corridors: abiaCorridors };
      }
      const inStateStops = allStops.filter(
        (stop) =>
          haversineDistanceMeters(
            selectedState.centerLat,
            selectedState.centerLon,
            stop.latitude,
            stop.longitude,
          ) <=
          selectedState.radiusKm * 1000,
      );
      const stateSlugs = new Set(inStateStops.map((stop) => stop.slug));
      const internalCorridors = allCorridors.filter(
        (corr) => stateSlugs.has(corr.origin_slug) && stateSlugs.has(corr.destination_slug),
      );
      if (internalCorridors.length > 0 && inStateStops.length >= 2) {
        return { stops: inStateStops, corridors: internalCorridors };
      }
      const connectedCorridors = allCorridors.filter(
        (corr) => stateSlugs.has(corr.origin_slug) || stateSlugs.has(corr.destination_slug),
      );
      const neighborSlugs = new Set<string>(stateSlugs);
      for (const corr of connectedCorridors) {
        neighborSlugs.add(corr.origin_slug);
        neighborSlugs.add(corr.destination_slug);
      }
      const expandedStops = allStops.filter((stop) => neighborSlugs.has(stop.slug));
      return { stops: expandedStops, corridors: connectedCorridors };
    }

    // Default "active" route framing anywhere in Nigeria
    const routeCoords = (activeItinerary?.legs ?? []).flatMap((leg) => leg.coordinates);
    if (routeCoords.length < 2) {
      const defaultStops = allStops.filter((stop) => stop.latitude < 5.05 && stop.longitude > 6.8);
      const defaultSlugs = new Set(defaultStops.map((stop) => stop.slug));
      const defaultCorridors = allCorridors.filter(
        (corr) => defaultSlugs.has(corr.origin_slug) && defaultSlugs.has(corr.destination_slug),
      );
      return { stops: defaultStops, corridors: defaultCorridors };
    }
    let minLon = 180;
    let maxLon = -180;
    let minLat = 90;
    let maxLat = -90;
    for (const [lon, lat] of routeCoords) {
      minLon = Math.min(minLon, lon);
      maxLon = Math.max(maxLon, lon);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    }
    const lonSpan = maxLon - minLon;
    const latSpan = maxLat - minLat;
    const isLongInterstate = Math.max(lonSpan, latSpan) > 1.25;
    const lonPad = Math.max(0.055, lonSpan * 0.36);
    const latPad = Math.max(0.048, latSpan * 0.36);
    const boxMinLon = minLon - lonPad;
    const boxMaxLon = maxLon + lonPad;
    const boxMinLat = minLat - latPad;
    const boxMaxLat = maxLat + latPad;

    const inBoxStops = allStops.filter((stop) => {
      if (activeRouteStopSlugs.has(stop.slug)) {
        return true;
      }
      const inside =
        stop.longitude >= boxMinLon &&
        stop.longitude <= boxMaxLon &&
        stop.latitude >= boxMinLat &&
        stop.latitude <= boxMaxLat;
      if (!inside) {
        return false;
      }
      return !isLongInterstate || MAJOR_HUB_SLUGS.has(stop.slug);
    });
    const inBoxSlugs = new Set(inBoxStops.map((stop) => stop.slug));
    const inBoxCorridors = allCorridors.filter(
      (corr) => inBoxSlugs.has(corr.origin_slug) && inBoxSlugs.has(corr.destination_slug),
    );
    return { stops: inBoxStops, corridors: inBoxCorridors };
  }, [activeItinerary, activeRouteStopSlugs, allCorridors, allStops, packs, regionFocus]);

  const focusedStops = focusedGraph.stops;
  const focusedCorridors = focusedGraph.corridors;

  const computedBounds: GeoBounds = useMemo(() => {
    const targetStops = focusedStops.length >= 2 ? focusedStops : allStops;
    let minLon = 180;
    let maxLon = -180;
    let minLat = 90;
    let maxLat = -90;
    for (const stop of targetStops) {
      minLon = Math.min(minLon, stop.longitude);
      maxLon = Math.max(maxLon, stop.longitude);
      minLat = Math.min(minLat, stop.latitude);
      maxLat = Math.max(maxLat, stop.latitude);
    }
    for (const corridor of focusedCorridors) {
      for (const [lon, lat] of corridor.coordinates) {
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
      }
    }
    for (const leg of activeItinerary?.legs ?? []) {
      if (regionFocus !== "active" && regionFocus !== "nigeria") {
        continue;
      }
      for (const [lon, lat] of leg.coordinates) {
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
      }
    }
    if (minLon >= maxLon || minLat >= maxLat) {
      return { minLon: 6.89, maxLon: 7.12, minLat: 4.77, maxLat: 4.92 };
    }
    const lonPad = Math.max(0.012, (maxLon - minLon) * 0.14);
    const latPad = Math.max(0.01, (maxLat - minLat) * 0.16);
    return {
      minLon: minLon - lonPad,
      maxLon: maxLon + lonPad,
      minLat: minLat - latPad,
      maxLat: maxLat + latPad,
    };
  }, [activeItinerary, allStops, focusedCorridors, focusedStops, regionFocus]);

  const frozenTraceBoundsRef = useRef<GeoBounds | null>(null);
  if (isTracingRoute) {
    if (!frozenTraceBoundsRef.current) {
      frozenTraceBoundsRef.current = computedBounds;
    }
  } else {
    frozenTraceBoundsRef.current = null;
  }
  const bounds: GeoBounds = frozenTraceBoundsRef.current ?? computedBounds;

  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;

  // 1. Mount persistent MapLibre GL instance once while Street Map mode is active
  useEffect(() => {
    if (viewMode !== "vector" || !isOnline || mapFailed || !mapContainerRef.current) {
      return;
    }
    let isDisposed = false;
    setIsVectorReady(false);
    const containerNode = mapContainerRef.current;

    const mountVectorMap = async (): Promise<void> => {
      try {
        const [maplibreModule, workerUrlModule, pmtilesModule] = await Promise.all([
          import("maplibre-gl"),
          import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
          import("pmtiles"),
          import("maplibre-gl/dist/maplibre-gl.css"),
        ]);
        if (isDisposed) {
          return;
        }
        if (!isWorkerConfigured) {
          maplibreModule.setWorkerUrl(workerUrlModule.default);
          isWorkerConfigured = true;
        }
        if (!isPmtilesRegistered) {
          const pmtilesProtocol = new pmtilesModule.Protocol();
          maplibreModule.addProtocol("pmtiles", pmtilesProtocol.tile);
          isPmtilesRegistered = true;
        }
        const initialBounds = boundsRef.current;
        const centerLon = (initialBounds.minLon + initialBounds.maxLon) / 2;
        const centerLat = (initialBounds.minLat + initialBounds.maxLat) / 2;
        const map = new maplibreModule.Map({
          container: containerNode,
          style: PUBLIC_VECTOR_STYLE_URL,
          center: [centerLon, centerLat],
          zoom: 11.4,
          attributionControl: false,
        });
        mapInstanceRef.current = map;
        map.on("error", (errEvt) => {
          // Only mark failed if style itself cannot load (ignore minor missing sprite glyphs)
          if (!map.isStyleLoaded() && errEvt?.error) {
            setMapFailed(true);
          }
        });
        map.on("load", () => {
          if (isDisposed) return;
          map.addSource("wayfare-corridors", {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
          map.addSource("wayfare-active-route", {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
          map.addSource("wayfare-stops", {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
          map.addSource("wayfare-trace-draft", {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });

          map.addLayer({
            id: "wayfare-corridors-casing",
            type: "line",
            source: "wayfare-corridors",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": "#111311", "line-width": 4.4, "line-opacity": 0.22 },
          });
          map.addLayer({
            id: "wayfare-corridors-layer",
            type: "line",
            source: "wayfare-corridors",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": "#526058", "line-width": 2.4, "line-opacity": 0.62 },
          });
          map.addLayer({
            id: "wayfare-active-glow",
            type: "line",
            source: "wayfare-active-route",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": "#187954", "line-width": 12, "line-opacity": 0.22 },
          });
          map.addLayer({
            id: "wayfare-active-casing",
            type: "line",
            source: "wayfare-active-route",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": [
                "match",
                ["get", "legKind"],
                "walk_transfer",
                "#6e450b",
                "#0c3d2a",
              ],
              "line-width": 7.6,
              "line-opacity": 0.94,
            },
          });
          map.addLayer({
            id: "wayfare-active-line",
            type: "line",
            source: "wayfare-active-route",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": [
                "match",
                ["get", "legKind"],
                "walk_transfer",
                "#d4942a",
                "#187954",
              ],
              "line-width": 4.4,
              "line-opacity": 0.98,
            },
          });
          map.addLayer({
            id: "wayfare-trace-draft-line",
            type: "line",
            source: "wayfare-trace-draft",
            filter: ["==", ["geometry-type"], "LineString"],
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": "#d4942a",
              "line-width": 4.2,
              "line-dasharray": [2, 2],
            },
          });
          map.addLayer({
            id: "wayfare-trace-draft-pts",
            type: "circle",
            source: "wayfare-trace-draft",
            filter: ["==", ["geometry-type"], "Point"],
            paint: {
              "circle-radius": 6.5,
              "circle-color": "#d4942a",
              "circle-stroke-width": 2,
              "circle-stroke-color": "#fffdf8",
            },
          });
          map.addLayer({
            id: "wayfare-stops-circle",
            type: "circle",
            source: "wayfare-stops",
            paint: {
              "circle-radius": ["match", ["get", "role"], "origin", 8, "dest", 8, 5.5],
              "circle-color": [
                "match",
                ["get", "role"],
                "origin",
                "#187954",
                "dest",
                "#d4942a",
                "#111311",
              ],
              "circle-stroke-width": 2.2,
              "circle-stroke-color": "#fffdf8",
            },
          });

          map.on("click", (mapClickEvt) => {
            if (!isTracingRef.current || isDraggingDestMapRef.current) return;
            const lon = Number(mapClickEvt.lngLat.lng.toFixed(6));
            const lat = Number(mapClickEvt.lngLat.lat.toFixed(6));
            if (isMovingDestRef.current) {
              setEditedDestCoord([lon, lat]);
              setSnappedDraftCoords(null);
              setIsMovingDestination(false);
              return;
            }
            setTracedWaypoints((curr) => [...curr, [lon, lat]]);
          });

          map.on("mousedown", "wayfare-stops-circle", (downEvt) => {
            if (!isTracingRef.current) return;
            const role = downEvt.features?.[0]?.properties?.role as string | undefined;
            if (role !== "dest") return;
            downEvt.preventDefault();
            isDraggingDestMapRef.current = true;
            map.dragPan.disable();
            map.getCanvas().style.cursor = "grabbing";
          });
          map.on("mousemove", (moveEvt) => {
            if (!isDraggingDestMapRef.current) return;
            const lon = Number(moveEvt.lngLat.lng.toFixed(6));
            const lat = Number(moveEvt.lngLat.lat.toFixed(6));
            setEditedDestCoord([lon, lat]);
            setSnappedDraftCoords(null);
          });
          map.on("mouseup", () => {
            if (!isDraggingDestMapRef.current) return;
            window.setTimeout(() => {
              isDraggingDestMapRef.current = false;
            }, 0);
            map.dragPan.enable();
            map.getCanvas().style.cursor = "";
          });

          map.on("click", "wayfare-stops-circle", (clickEvt) => {
            if (isTracingRef.current) return;
            const slug = clickEvt.features?.[0]?.properties?.slug as string | undefined;
            if (!slug) return;
            const found = allStopsRef.current.find((stop) => stop.slug === slug);
            if (found) {
              setInspectedStop(found);
              if (window.innerWidth < 960) {
                onRequestMinimizeRef.current?.("inspect");
              }
            }
          });
          map.on("mouseenter", "wayfare-stops-circle", () => {
            map.getCanvas().style.cursor = "pointer";
          });
          map.on("mouseleave", "wayfare-stops-circle", () => {
            map.getCanvas().style.cursor = "";
          });

          setIsVectorReady(true);
        });
      } catch {
        if (!isDisposed) {
          setMapFailed(true);
        }
      }
    };

    void mountVectorMap();
    return () => {
      isDisposed = true;
      setIsVectorReady(false);
      mapInstanceRef.current?.remove();
      mapInstanceRef.current = null;
    };
  }, [viewMode, isOnline, mapFailed]);

  // 2. Sync live corridors, active route, and clickable stops into MapLibre sources
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !isVectorReady || isTracingRoute) {
      return;
    }
    const corridorsSrc = map.getSource("wayfare-corridors") as GeoJSONSource | undefined;
    const activeSrc = map.getSource("wayfare-active-route") as GeoJSONSource | undefined;
    const stopsSrc = map.getSource("wayfare-stops") as GeoJSONSource | undefined;

    corridorsSrc?.setData({
      type: "FeatureCollection",
      features: allCorridors.map((corridor) => ({
        type: "Feature" as const,
        properties: { slug: corridor.slug },
        geometry: {
          type: "LineString" as const,
          coordinates: corridor.coordinates.map(([lon, lat]) => [lon, lat]),
        },
      })),
    });

    activeSrc?.setData({
      type: "FeatureCollection",
      features: (activeItinerary?.legs ?? [])
        .filter((leg) => leg.coordinates.length >= 2)
        .map((leg, idx) => ({
          type: "Feature" as const,
          properties: { idx, legKind: leg.legKind },
          geometry: {
            type: "LineString" as const,
            coordinates: leg.coordinates.map(([lon, lat]) => [lon, lat]),
          },
        })),
    });

    const firstSlug = activeItinerary?.legs[0]?.originSlug ?? null;
    const lastSlug = activeItinerary?.legs[activeItinerary.legs.length - 1]?.destinationSlug ?? null;
    stopsSrc?.setData({
      type: "FeatureCollection",
      features: allStops.map((stop) => ({
        type: "Feature" as const,
        properties: {
          slug: stop.slug,
          name: stop.name,
          role: stop.slug === firstSlug ? "origin" : stop.slug === lastSlug ? "dest" : "hub",
        },
        geometry: {
          type: "Point" as const,
          coordinates: [stop.longitude, stop.latitude],
        },
      })),
    });
  }, [isVectorReady, allCorridors, allStops, activeItinerary]);

  const svgWidth = Math.max(280, canvasSize.width);
  const svgHeight = Math.max(220, canvasSize.height);
  // Matches CSS `--dock-width: clamp(356px, 31vw, 444px)` + margin when expanded on >= 960px
  const desktopDockClearance =
    isDesktopStage && !isDockMinimized
      ? Math.round(Math.min(444, Math.max(356, svgWidth * 0.31)) + 42)
      : 36;

  // 3. Smoothly fit Street Map camera whenever region focus, dock state, or searched route changes
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !isVectorReady || isTracingRoute) {
      return;
    }
    try {
      map.resize();
      map.fitBounds(
        [
          [bounds.minLon, bounds.minLat],
          [bounds.maxLon, bounds.maxLat],
        ],
        {
          padding: isDesktopStage
            ? {
                top: isDockMinimized ? 116 : 96,
                bottom: 64,
                left: desktopDockClearance,
                right: 48,
              }
            : { top: 102, bottom: 52, left: 28, right: 28 },
          duration: 500,
          maxZoom: 14.4,
        },
      );
    } catch {
      // Ignore transient fitBounds errors during resize
    }
  }, [isVectorReady, bounds, isDesktopStage, isDockMinimized, desktopDockClearance]);

  const transitLegs = useMemo(
    () => (activeItinerary?.legs ?? []).filter((leg) => leg.legKind === "transit"),
    [activeItinerary],
  );

  useEffect(() => {
    setEditableLegIndex(0);
    setEditedDestCoord(null);
    setIsMovingDestination(false);
  }, [activeItinerary]);

  const editableTransitLeg = transitLegs[editableLegIndex] ?? transitLegs[0] ?? null;

  const rawDraftCoords = useMemo(() => {
    if (
      !isTracingRoute ||
      !editableTransitLeg ||
      (tracedWaypoints.length === 0 && editedDestCoord === null)
    ) {
      return [];
    }
    const startStop = allStops.find((stop) => stop.slug === editableTransitLeg.originSlug);
    const endStop = allStops.find((stop) => stop.slug === editableTransitLeg.destinationSlug);
    const startCoord: readonly [number, number] | undefined =
      editableTransitLeg.coordinates[0] ??
      (startStop ? [startStop.longitude, startStop.latitude] : undefined);
    const baseEndCoord: readonly [number, number] | undefined =
      editableTransitLeg.coordinates[editableTransitLeg.coordinates.length - 1] ??
      (endStop ? [endStop.longitude, endStop.latitude] : undefined);
    const endCoord = editedDestCoord ?? baseEndCoord;
    return [
      ...(startCoord ? [startCoord] : []),
      ...tracedWaypoints,
      ...(endCoord ? [endCoord] : []),
    ];
  }, [allStops, editableTransitLeg, editedDestCoord, isTracingRoute, tracedWaypoints]);

  // Live street & lane snapping preview while tapping waypoints or moving destination on the map
  useEffect(() => {
    if (!isTracingRoute || !snapTraceToRoads || rawDraftCoords.length < 2 || !isOnline) {
      setSnappedDraftCoords(null);
      setIsSnappingPreview(false);
      return;
    }
    const controller = new AbortController();
    setIsSnappingPreview(true);
    const debounceId = window.setTimeout(() => {
      void snapWaypointsToStreets(rawDraftCoords, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) {
            setSnappedDraftCoords(result.didSnap ? result.coordinates : null);
            setIsSnappingPreview(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setIsSnappingPreview(false);
          }
        });
    }, 130);
    return () => {
      controller.abort();
      window.clearTimeout(debounceId);
    };
  }, [isOnline, isTracingRoute, rawDraftCoords, snapTraceToRoads]);

  const traceDraftPreviewCoords = useMemo(() => {
    if (snapTraceToRoads && snappedDraftCoords && snappedDraftCoords.length >= 2) {
      return snappedDraftCoords;
    }
    return rawDraftCoords;
  }, [rawDraftCoords, snapTraceToRoads, snappedDraftCoords]);

  // Sync live user-traced route draft into MapLibre Street Map
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !isVectorReady) return;
    const draftSrc = map.getSource("wayfare-trace-draft") as GeoJSONSource | undefined;
    if (!draftSrc) return;
    if (!isTracingRoute || (tracedWaypoints.length === 0 && editedDestCoord === null)) {
      draftSrc.setData({ type: "FeatureCollection", features: [] });
      return;
    }
    draftSrc.setData({
      type: "FeatureCollection",
      features: [
        ...(traceDraftPreviewCoords.length >= 2
          ? [
              {
                type: "Feature" as const,
                properties: {},
                geometry: {
                  type: "LineString" as const,
                  coordinates: traceDraftPreviewCoords.map(([lon, lat]) => [lon, lat]),
                },
              },
            ]
          : []),
        ...tracedWaypoints.map(([lon, lat], idx) => ({
          type: "Feature" as const,
          properties: { idx },
          geometry: { type: "Point" as const, coordinates: [lon, lat] },
        })),
      ],
    });
  }, [isTracingRoute, isVectorReady, traceDraftPreviewCoords, tracedWaypoints]);

  const projectionMetrics = useMemo(() => {
    const padLeft = isDesktopStage ? desktopDockClearance + 22 : 30;
    const padRight = isDesktopStage ? 52 : 30;
    const padTop = isDesktopStage ? (isDockMinimized ? 116 : 104) : 104;
    const padBottom = isDesktopStage ? 72 : 56;
    const availW = Math.max(120, svgWidth - padLeft - padRight);
    const availH = Math.max(110, svgHeight - padTop - padBottom);

    const meanLatRad = (((bounds.minLat + bounds.maxLat) / 2) * Math.PI) / 180;
    const lonSpanKm = Math.max(0.002, (bounds.maxLon - bounds.minLon) * Math.cos(meanLatRad));
    const latSpanKm = Math.max(0.002, bounds.maxLat - bounds.minLat);

    const scale = Math.min(availW / lonSpanKm, availH / latSpanKm);
    const drawnW = lonSpanKm * scale;
    const drawnH = latSpanKm * scale;
    const originX = padLeft + (availW - drawnW) / 2;
    const originY = padTop + (availH - drawnH) / 2;
    return { meanLatRad, scale, originX, originY };
  }, [bounds, desktopDockClearance, isDesktopStage, isDockMinimized, svgHeight, svgWidth]);

  const projectToSvg = useMemo(() => {
    const { meanLatRad, scale, originX, originY } = projectionMetrics;
    return (lon: number, lat: number): { svgX: number; svgY: number } => ({
      svgX: originX + (lon - bounds.minLon) * Math.cos(meanLatRad) * scale,
      svgY: originY + (bounds.maxLat - lat) * scale,
    });
  }, [bounds.maxLat, bounds.minLon, projectionMetrics]);

  const formatSmoothPath = (coords: readonly (readonly [number, number])[]): string => {
    if (coords.length === 0) {
      return "";
    }
    const pts = coords.map(([lon, lat]) => projectToSvg(lon, lat));
    const first = pts[0]!;
    if (pts.length === 1) {
      return `M ${first.svgX.toFixed(1)} ${first.svgY.toFixed(1)}`;
    }
    if (pts.length === 2) {
      const second = pts[1]!;
      const midX = (first.svgX + second.svgX) / 2;
      const midY = (first.svgY + second.svgY) / 2;
      const dx = second.svgX - first.svgX;
      const dy = second.svgY - first.svgY;
      const len = Math.hypot(dx, dy) || 1;
      const curveOffset = Math.min(14, len * 0.08);
      const ctrlX = midX - (dy / len) * curveOffset;
      const ctrlY = midY + (dx / len) * curveOffset;
      return `M ${first.svgX.toFixed(1)} ${first.svgY.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${second.svgX.toFixed(1)} ${second.svgY.toFixed(1)}`;
    }
    return pts
      .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.svgX.toFixed(1)} ${pt.svgY.toFixed(1)}`)
      .join(" ");
  };

  const activeEndpointSlugs = useMemo(() => {
    if (!activeItinerary || activeItinerary.legs.length === 0) {
      return { origin: null, destination: null, transfers: new Set<string>() };
    }
    const firstLeg = activeItinerary.legs[0]!;
    const lastLeg = activeItinerary.legs[activeItinerary.legs.length - 1]!;
    const transfers = new Set<string>();
    for (const leg of activeItinerary.legs) {
      if (leg.originSlug !== firstLeg.originSlug) transfers.add(leg.originSlug);
      if (leg.destinationSlug !== lastLeg.destinationSlug) transfers.add(leg.destinationSlug);
    }
    return {
      origin: firstLeg.originSlug,
      destination: lastLeg.destinationSlug,
      transfers,
    };
  }, [activeItinerary]);

  // Greedy non-overlapping label layout so hub names never collide with dots or each other
  const hubRenderNodes = useMemo(() => {
    const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const minVisibleX = isDesktopStage && !isDockMinimized ? desktopDockClearance : 8;
    const maxVisibleX = svgWidth - 8;
    const minVisibleY = isDesktopStage ? 78 : 92;
    const maxVisibleY = svgHeight - 28;

    for (const stop of focusedStops) {
      const pt = projectToSvg(stop.longitude, stop.latitude);
      occupied.push({
        x1: pt.svgX - 7,
        y1: pt.svgY - 7,
        x2: pt.svgX + 7,
        y2: pt.svgY + 7,
      });
    }

    const prioritized = [...focusedStops].sort((left, right) => {
      const score = (item: StopZoneItem): number => {
        if (
          item.slug === activeEndpointSlugs.origin ||
          item.slug === activeEndpointSlugs.destination
        ) {
          return 4;
        }
        if (activeEndpointSlugs.transfers.has(item.slug)) return 3;
        if (MAJOR_HUB_SLUGS.has(item.slug)) return 2;
        return 1;
      };
      return score(right) - score(left);
    });

    return prioritized.map((stop) => {
      const projected = projectToSvg(stop.longitude, stop.latitude);
      const isOrigin = stop.slug === activeEndpointSlugs.origin;
      const isDest = stop.slug === activeEndpointSlugs.destination;
      const isTransfer = activeEndpointSlugs.transfers.has(stop.slug);
      const isMajor = MAJOR_HUB_SLUGS.has(stop.slug);

      const shortLabel = stop.name
        .replace(/\s*\([^)]*\)/g, "")
        .replace(
          /\s*(\/[^,]+|\s+(Junction|Central Hub|Flyover|Market|Motor Park|Housing Estate)).*$/i,
          "",
        )
        .replace(/\s+Gate$/i, (match, _offset, full) => (full.startsWith("Isi") ? match : ""))
        .trim()
        .slice(0, 18);
      const pillW = Math.round(shortLabel.length * 6.3 + 13);
      const pillH = 19;

      const candidates = [
        { lx: projected.svgX + 12, ly: projected.svgY - pillH / 2 },
        { lx: projected.svgX - 12 - pillW, ly: projected.svgY - pillH / 2 },
        { lx: projected.svgX - pillW / 2, ly: projected.svgY - pillH - 11 },
        { lx: projected.svgX - pillW / 2, ly: projected.svgY + 11 },
      ];

      let chosenLabelBox: { lx: number; ly: number } | null = null;
      for (const cand of candidates) {
        const box = {
          x1: cand.lx - 2,
          y1: cand.ly - 2,
          x2: cand.lx + pillW + 2,
          y2: cand.ly + pillH + 2,
        };
        const inViewport =
          box.x1 >= minVisibleX &&
          box.x2 <= maxVisibleX &&
          box.y1 >= minVisibleY &&
          box.y2 <= maxVisibleY;
        if (!inViewport) {
          continue;
        }
        const collides = occupied.some(
          (other) =>
            !(
              box.x2 < other.x1 ||
              box.x1 > other.x2 ||
              box.y2 < other.y1 ||
              box.y1 > other.y2
            ),
        );
        if (!collides) {
          chosenLabelBox = cand;
          occupied.push(box);
          break;
        }
      }

      return {
        stop,
        projected,
        isOrigin,
        isDest,
        isTransfer,
        isMajor,
        shortLabel,
        pillW,
        pillH,
        chosenLabelBox,
      };
    });
  }, [
    activeEndpointSlugs,
    desktopDockClearance,
    focusedStops,
    isDesktopStage,
    isDockMinimized,
    projectToSvg,
    svgHeight,
    svgWidth,
  ]);

  const graticuleLines = useMemo(() => {
    const verticals: number[] = [];
    const horizontals: number[] = [];
    const stepX = Math.round(svgWidth / 9);
    const stepY = Math.round(svgHeight / 7);
    for (let gx = stepX; gx < svgWidth; gx += stepX) verticals.push(gx);
    for (let gy = stepY; gy < svgHeight; gy += stepY) horizontals.push(gy);
    return { verticals, horizontals };
  }, [svgHeight, svgWidth]);

  const riverRibbonPath = useMemo(() => {
    const isPhViewport =
      bounds.minLon > 6.75 &&
      bounds.maxLon < 7.22 &&
      bounds.minLat > 4.68 &&
      bounds.maxLat < 5.05;
    if (isPhViewport) {
      return formatSmoothPath([
        [6.898, 4.912],
        [6.904, 4.882],
        [6.915, 4.842],
        [6.942, 4.795],
        [6.988, 4.768],
      ]);
    }
    const isUmuahiaViewport =
      bounds.minLon > 7.34 &&
      bounds.maxLon < 7.66 &&
      bounds.minLat > 5.35 &&
      bounds.maxLat < 5.68;
    if (isUmuahiaViewport) {
      return formatSmoothPath([
        [7.542, 5.565],
        [7.534, 5.522],
        [7.526, 5.475],
      ]);
    }
    return null;
  }, [bounds, projectToSvg]);

  const handleSvgWheel = (wheelEvt: React.WheelEvent<SVGSVGElement>): void => {
    const factor = wheelEvt.deltaY < 0 ? 1.18 : 0.85;
    setCamera((curr) => ({
      ...curr,
      zoom: Math.max(0.85, Math.min(3.5, Number((curr.zoom * factor).toFixed(2)))),
    }));
  };

  const handleSvgPointerDown = (ptrEvt: React.PointerEvent<SVGSVGElement>): void => {
    if (ptrEvt.button !== 0) return;
    svgPanRef.current = {
      startX: ptrEvt.clientX,
      startY: ptrEvt.clientY,
      basePanX: camera.panX,
      basePanY: camera.panY,
      moved: false,
    };
  };

  const handleSvgPointerMove = (ptrEvt: React.PointerEvent<SVGSVGElement>): void => {
    const panInfo = svgPanRef.current;
    if (!panInfo) return;
    const dx = ptrEvt.clientX - panInfo.startX;
    const dy = ptrEvt.clientY - panInfo.startY;
    if (!panInfo.moved && Math.hypot(dx, dy) < 5) return;
    panInfo.moved = true;
    setCamera((curr) => ({
      ...curr,
      panX: panInfo.basePanX + dx / curr.zoom,
      panY: panInfo.basePanY + dy / curr.zoom,
    }));
  };

  const svgClientToLonLat = (clientX: number, clientY: number): [number, number] | null => {
    if (!svgElementRef.current) {
      return null;
    }
    const rect = svgElementRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    const ratioX = (clientX - rect.left) / rect.width;
    const ratioY = (clientY - rect.top) / rect.height;
    const svgX = vbMinX + ratioX * vbWidth;
    const svgY = vbMinY + ratioY * vbHeight;
    const { meanLatRad, scale, originX, originY } = projectionMetrics;
    const lon = Number(
      (bounds.minLon + (svgX - originX) / (Math.cos(meanLatRad) * scale)).toFixed(6),
    );
    const lat = Number((bounds.maxLat - (svgY - originY) / scale).toFixed(6));
    return [lon, lat];
  };

  const handleSvgPointerUp = (ptrEvt: React.PointerEvent<SVGSVGElement>): void => {
    const panInfo = svgPanRef.current;
    svgPanRef.current = null;
    if (isDraggingDestSvgRef.current) {
      return;
    }
    if (isTracingRoute && panInfo && !panInfo.moved) {
      const pair = svgClientToLonLat(ptrEvt.clientX, ptrEvt.clientY);
      if (pair) {
        if (isMovingDestination) {
          setEditedDestCoord(pair);
          setSnappedDraftCoords(null);
          setIsMovingDestination(false);
        } else {
          setTracedWaypoints((curr) => [...curr, pair]);
        }
      }
    }
  };

  const handleSaveTrace = async (): Promise<void> => {
    if (
      !onSaveTracedRoute ||
      !editableTransitLeg ||
      (tracedWaypoints.length < 1 && editedDestCoord === null)
    ) {
      return;
    }
    setIsSavingTrace(true);
    try {
      let bestCoordinates: readonly (readonly [number, number])[] = traceDraftPreviewCoords;
      if (snapTraceToRoads && isOnline && (!snappedDraftCoords || isSnappingPreview)) {
        const freshSnap = await snapWaypointsToStreets(rawDraftCoords);
        if (freshSnap.didSnap && freshSnap.coordinates.length >= 2) {
          bestCoordinates = freshSnap.coordinates;
        }
      }
      // Only send corridorSlug if the corridor's native direction matches this leg (not a sub-segment or reverse leg)
      const exactForwardCorridor = allCorridors.find(
        (corr) =>
          corr.slug === editableTransitLeg.corridorSlug &&
          corr.origin_slug === editableTransitLeg.originSlug &&
          corr.destination_slug === editableTransitLeg.destinationSlug,
      );
      const startStop = allStops.find((stop) => stop.slug === editableTransitLeg.originSlug);
      const endStop = allStops.find((stop) => stop.slug === editableTransitLeg.destinationSlug);
      const originCoords: readonly [number, number] =
        editableTransitLeg.coordinates[0] ??
        (startStop
          ? [startStop.longitude, startStop.latitude]
          : (tracedWaypoints[0] ?? editedDestCoord!));
      const baseDestCoords: readonly [number, number] =
        editableTransitLeg.coordinates[editableTransitLeg.coordinates.length - 1] ??
        (endStop
          ? [endStop.longitude, endStop.latitude]
          : (tracedWaypoints[tracedWaypoints.length - 1] ?? originCoords));
      const destinationCoords: readonly [number, number] = editedDestCoord ?? baseDestCoords;
      await onSaveTracedRoute({
        corridorSlug: exactForwardCorridor?.slug ?? null,
        originSlug: editableTransitLeg.originSlug,
        destinationSlug: editableTransitLeg.destinationSlug,
        originLabel: editableTransitLeg.originName,
        destinationLabel: editableTransitLeg.destinationName,
        originCoords,
        destinationCoords,
        isDestinationEdited: editedDestCoord !== null,
        waypoints: tracedWaypoints,
        preSnappedCoordinates: bestCoordinates,
        snapToRoads: snapTraceToRoads,
        vehicleModes: editableTransitLeg.vehicleModes,
        fareMin: editableTransitLeg.fareMin,
        fareMax: editableTransitLeg.fareMax,
      });
      setIsTracingRoute(false);
      setTracedWaypoints([]);
      setEditedDestCoord(null);
      setIsMovingDestination(false);
      setSnappedDraftCoords(null);
    } finally {
      setIsSavingTrace(false);
    }
  };

  const handleLocateMe = (): void => {
    if (allStops.length === 0 || isLocating) {
      return;
    }
    const applyNearestFromCoords = (latitude: number, longitude: number): void => {
      let closest = allStops[0]!;
      let bestMeters = Number.POSITIVE_INFINITY;
      for (const stop of allStops) {
        const dist = haversineDistanceMeters(latitude, longitude, stop.latitude, stop.longitude);
        if (dist < bestMeters) {
          bestMeters = dist;
          closest = stop;
        }
      }
      let nearestState = NIGERIA_STATES[0];
      let nearestStateDist = Number.POSITIVE_INFINITY;
      for (const state of NIGERIA_STATES) {
        const stateDist = haversineDistanceMeters(
          closest.latitude,
          closest.longitude,
          state.centerLat,
          state.centerLon,
        );
        if (stateDist < nearestStateDist) {
          nearestStateDist = stateDist;
          nearestState = state;
        }
      }
      if (nearestState) {
        setRegionFocus(nearestState.code);
      }
      setInspectedStop(closest);
      onLocateNearestStop?.(closest);
    };

    if (onRequestLocation) {
      setIsLocating(true);
      void onRequestLocation()
        .then((fix) => {
          setIsLocating(false);
          applyNearestFromCoords(fix.latitude, fix.longitude);
        })
        .catch((err: unknown) => {
          setIsLocating(false);
          onLocationError?.(
            err instanceof Error
              ? err.message
              : "Could not pinpoint your location right now.",
          );
        });
      return;
    }

    if (!("geolocation" in navigator)) {
      onLocationError?.("Location is unavailable in this browser.");
      return;
    }
    setIsLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setIsLocating(false);
        applyNearestFromCoords(pos.coords.latitude, pos.coords.longitude);
      },
      (geoError) => {
        setIsLocating(false);
        onLocationError?.(formatGeolocationError(geoError));
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 },
    );
  };

  // Compute viewBox for Diagram zoom/pan centered around the open map stage
  const stageCenterX =
    isDesktopStage && !isDockMinimized
      ? desktopDockClearance + (svgWidth - desktopDockClearance - 40) / 2
      : svgWidth / 2;
  const stageCenterY = svgHeight / 2;
  const vbWidth = svgWidth / camera.zoom;
  const vbHeight = svgHeight / camera.zoom;
  const vbMinX = stageCenterX - vbWidth / 2 - camera.panX;
  const vbMinY = stageCenterY - vbHeight / 2 - camera.panY;

  const activeRegionLabel = useMemo(() => {
    if (regionFocus === "active") return "Active Route";
    if (regionFocus === "nigeria") return "All Nigeria";
    if (regionFocus === "rivers-abia") return "PH - Aba - Umuahia";
    return NIGERIA_STATES.find((state) => state.code === regionFocus)?.label ?? "Active Route";
  }, [regionFocus]);

  const regionPresets = useMemo(
    () => [
      { code: "active", label: "Active Route", hint: "Follows your searched route" },
      { code: "nigeria", label: "All Nigeria", hint: "36 states + FCT Abuja" },
      { code: "rivers-abia", label: "PH - Aba - Umuahia", hint: "Regional corridor" },
    ],
    [],
  );

  const regionFilterNeedle = regionFilter.trim().toLowerCase();
  const filteredPresets = useMemo(
    () =>
      regionFilterNeedle
        ? regionPresets.filter(
            (preset) =>
              preset.label.toLowerCase().includes(regionFilterNeedle) ||
              preset.hint.toLowerCase().includes(regionFilterNeedle),
          )
        : regionPresets,
    [regionFilterNeedle, regionPresets],
  );
  const filteredStates = useMemo(
    () =>
      regionFilterNeedle
        ? NIGERIA_STATES.filter((state) => state.label.toLowerCase().includes(regionFilterNeedle))
        : NIGERIA_STATES,
    [regionFilterNeedle],
  );

  const selectRegionFocus = (nextRegion: MapRegionFocus): void => {
    setRegionFocus(nextRegion);
    setCamera({ zoom: 1, panX: 0, panY: 0 });
    setIsRegionMenuOpen(false);
    setRegionFilter("");
  };

  return (
    <div
      ref={canvasWrapRef}
      className="map-canvas-wrap"
      role="region"
      aria-label="Nigeria transit and fare map"
    >
      <div className="map-hud-top">
        <div className="hud-pill-group" role="group" aria-label="Choose state or area">
          <button
            ref={regionTriggerRef}
            type="button"
            className="region-picker-btn"
            aria-haspopup="listbox"
            aria-expanded={isRegionMenuOpen}
            aria-label={`Map view: ${activeRegionLabel}. Choose state or area`}
            onClick={() => setIsRegionMenuOpen((curr) => !curr)}
            data-testid="region-focus-select"
          >
            <span className="region-picker-dot" aria-hidden="true" />
            <span className="region-picker-label">{activeRegionLabel}</span>
            <IconChevronDown
              size={13}
              className={`region-picker-chevron ${isRegionMenuOpen ? "is-open" : ""}`}
            />
          </button>
        </div>

        <div className="hud-pill-group" role="group" aria-label="Map style">
          <button
            type="button"
            className="hud-seg-btn"
            aria-pressed={viewMode === "schematic"}
            onClick={() => setViewMode("schematic")}
            data-testid="view-mode-diagram"
          >
            Diagram
          </button>
          <button
            type="button"
            className="hud-seg-btn"
            aria-pressed={viewMode === "vector"}
            onClick={() => {
              setMapFailed(false);
              setViewMode("vector");
            }}
            data-testid="view-mode-street"
          >
            Street Map
          </button>
          <button
            type="button"
            className="hud-seg-btn"
            onClick={handleLocateMe}
            aria-label="Find nearest stop to my location"
            data-testid="locate-me-btn"
          >
            <IconLocate size={13} />
            <span>{isLocating ? "..." : "Near Me"}</span>
          </button>
          {editableTransitLeg && onSaveTracedRoute ? (
            <button
              type="button"
              className="hud-seg-btn"
              aria-pressed={isTracingRoute}
              onClick={() => {
                const nextTracing = !isTracingRoute;
                setIsTracingRoute(nextTracing);
                setTracedWaypoints([]);
                setEditedDestCoord(null);
                setIsMovingDestination(false);
                setSnappedDraftCoords(null);
                setInspectedStop(null);
                if (nextTracing) {
                  onRequestMinimizeDock?.("trace");
                }
              }}
              data-testid="toggle-trace-route-btn"
            >
              <span>{isTracingRoute ? "Editing Line" : "Edit Route"}</span>
            </button>
          ) : null}
        </div>
      </div>

      {isRegionMenuOpen ? (
        <div
          ref={regionMenuRef}
          className="region-picker-menu"
          role="listbox"
          aria-label="Choose Nigerian state or map view"
          data-testid="region-picker-menu"
        >
          <div className="region-picker-search">
            <DissolveInput
              aria-label="Filter state or view"
              clearLabel="Clear state filter"
              value={regionFilter}
              onValueChange={setRegionFilter}
              placeholder="Filter state or view..."
              autoFocus
            />
          </div>

          <div className="region-picker-list">
            {filteredPresets.length > 0 ? (
              <>
                <div className="suggestion-section-label">Map Views</div>
                {filteredPresets.map((preset) => {
                  const isSelected = regionFocus === preset.code;
                  return (
                    <button
                      key={preset.code}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`region-picker-option ${isSelected ? "is-selected" : ""}`}
                      onClick={() => selectRegionFocus(preset.code)}
                      data-testid={`region-option-${preset.code}`}
                    >
                      <span className="region-option-main">
                        <span className="region-option-title">{preset.label}</span>
                        <span className="region-option-sub">{preset.hint}</span>
                      </span>
                      {isSelected ? (
                        <IconCheck size={14} className="region-option-check" />
                      ) : null}
                    </button>
                  );
                })}
              </>
            ) : null}

            {filteredStates.length > 0 ? (
              <>
                <div className="suggestion-section-label">States &amp; FCT Abuja</div>
                {filteredStates.map((state) => {
                  const isSelected = regionFocus === state.code;
                  return (
                    <button
                      key={state.code}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`region-picker-option ${isSelected ? "is-selected" : ""}`}
                      onClick={() => selectRegionFocus(state.code)}
                      data-testid={`region-option-${state.code}`}
                    >
                      <span className="region-option-title">{state.label}</span>
                      {isSelected ? (
                        <IconCheck size={14} className="region-option-check" />
                      ) : null}
                    </button>
                  );
                })}
              </>
            ) : null}

            {filteredPresets.length === 0 && filteredStates.length === 0 ? (
              <div className="region-picker-empty">No matching state or view</div>
            ) : null}
          </div>
        </div>
      ) : null}

      {viewMode === "vector" ? (
        !isOnline || mapFailed ? (
          <div
            style={{
              width: "100%",
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "1.25rem",
              paddingLeft:
                isDesktopStage && !isDockMinimized ? `${desktopDockClearance}px` : "1.25rem",
            }}
          >
            <div
              style={{
                maxWidth: "360px",
                padding: "1.1rem",
                borderRadius: "var(--radius-md)",
                background: "var(--glass-elevated)",
                border: "1px solid var(--border-strong)",
                textAlign: "center",
              }}
            >
              <strong style={{ display: "block", marginBottom: "0.35rem" }}>
                {!isOnline ? "Street tiles need internet" : "Street tiles could not load"}
              </strong>
              <p className="field-hint" style={{ margin: "0 0 0.75rem" }}>
                The offline Diagram works anytime without mobile data.
              </p>
              <div className="chip-row" style={{ justifyContent: "center" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setViewMode("schematic")}
                >
                  Switch to Diagram
                </button>
                {isOnline ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setMapFailed(false);
                    }}
                  >
                    Retry
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          <div
            ref={mapContainerRef}
            style={{ width: "100%", height: "100%" }}
            data-testid="vector-map-canvas"
          />
        )
      ) : (
        <>
          <svg
            ref={svgElementRef}
            viewBox={`${vbMinX.toFixed(1)} ${vbMinY.toFixed(1)} ${vbWidth.toFixed(1)} ${vbHeight.toFixed(1)}`}
            className="schematic-svg"
            style={{
              cursor: isTracingRoute
                ? "crosshair"
                : svgPanRef.current?.moved
                  ? "grabbing"
                  : "grab",
              touchAction: "none",
            }}
            role="img"
            aria-label="Transit diagram of routes and stops"
            data-testid="offline-schematic-svg"
            onWheel={handleSvgWheel}
            onPointerDown={handleSvgPointerDown}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            onPointerLeave={handleSvgPointerUp}
          >
            <defs>
              <filter id="corridor-glow" x="-25%" y="-25%" width="150%" height="150%">
                <feGaussianBlur stdDeviation="4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            <g aria-hidden="true">
              {graticuleLines.verticals.map((gx) => (
                <line
                  key={`vx-${gx}`}
                  x1={gx}
                  y1={0}
                  x2={gx}
                  y2={svgHeight}
                  stroke="var(--map-grid)"
                  strokeWidth="1"
                />
              ))}
              {graticuleLines.horizontals.map((gy) => (
                <line
                  key={`hy-${gy}`}
                  x1={0}
                  y1={gy}
                  x2={svgWidth}
                  y2={gy}
                  stroke="var(--map-grid)"
                  strokeWidth="1"
                />
              ))}
            </g>

            {riverRibbonPath ? (
              <path
                d={riverRibbonPath}
                fill="none"
                stroke="var(--map-water)"
                strokeWidth="22"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              />
            ) : null}

            {/* Background Network Corridors */}
            {focusedCorridors.map((corridor) => (
              <path
                key={corridor.slug}
                d={formatSmoothPath(corridor.coordinates)}
                fill="none"
                stroke="var(--map-corridor-idle)"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeOpacity="0.68"
              />
            ))}

            {/* Highlighted Active Route Legs (exact origin->destination sub-segments!) */}
            {(activeItinerary?.legs ?? [])
              .filter((leg) => leg.coordinates.length >= 2)
              .map((leg, idx) => {
                const pathData = formatSmoothPath(leg.coordinates);
                if (leg.legKind === "walk_transfer") {
                  return (
                    <path
                      key={`walk-${idx}`}
                      d={pathData}
                      fill="none"
                      stroke="var(--accent-amber)"
                      strokeWidth="3.2"
                      strokeDasharray="5 6"
                      strokeLinecap="round"
                    />
                  );
                }
                return (
                  <g key={`active-leg-${idx}`}>
                    <path
                      d={pathData}
                      fill="none"
                      stroke="var(--accent-emerald)"
                      strokeWidth="9"
                      strokeOpacity="0.22"
                      strokeLinecap="round"
                      filter="url(#corridor-glow)"
                    />
                    <path
                      d={pathData}
                      fill="none"
                      stroke="var(--accent-emerald)"
                      strokeWidth="4.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <path
                      d={pathData}
                      fill="none"
                      stroke="#ecfdf5"
                      strokeWidth="2"
                      strokeDasharray="6 22"
                      strokeLinecap="round"
                      className="corridor-flow-dash"
                    />
                  </g>
                );
              })}

            {/* Clickable Stops & Non-Overlapping Labels */}
            {hubRenderNodes.map((node) => {
              const {
                stop,
                projected,
                isOrigin,
                isDest,
                isTransfer,
                isMajor,
                shortLabel,
                pillW,
                pillH,
                chosenLabelBox,
              } = node;
              const radius = isOrigin || isDest ? 7.5 : isTransfer ? 6.2 : isMajor ? 5 : 4;
              const fill = isOrigin
                ? "var(--accent-emerald)"
                : isDest
                  ? "var(--accent-amber)"
                  : isTransfer
                    ? "var(--accent-cyan)"
                    : "var(--map-hub-fill)";
              const stroke =
                isOrigin || isDest || isTransfer ? "#ffffff" : "var(--map-hub-stroke)";

              return (
                  <g
                    key={stop.slug}
                    style={{
                      cursor: isTracingRoute
                        ? isDest
                          ? "grab"
                          : "crosshair"
                        : "pointer",
                    }}
                    onPointerDown={
                      isTracingRoute && isDest
                        ? (downEvt) => {
                            if (downEvt.button !== 0) return;
                            downEvt.stopPropagation();
                            isDraggingDestSvgRef.current = true;
                            downEvt.currentTarget.setPointerCapture(downEvt.pointerId);
                          }
                        : undefined
                    }
                    onPointerMove={
                      isTracingRoute && isDest
                        ? (moveEvt) => {
                            if (
                              !isDraggingDestSvgRef.current ||
                              !moveEvt.currentTarget.hasPointerCapture(moveEvt.pointerId)
                            ) {
                              return;
                            }
                            moveEvt.stopPropagation();
                            const pair = svgClientToLonLat(moveEvt.clientX, moveEvt.clientY);
                            if (pair) {
                              setEditedDestCoord(pair);
                              setSnappedDraftCoords(null);
                            }
                          }
                        : undefined
                    }
                    onPointerUp={
                      isTracingRoute && isDest
                        ? (upEvt) => {
                            upEvt.stopPropagation();
                            if (upEvt.currentTarget.hasPointerCapture(upEvt.pointerId)) {
                              upEvt.currentTarget.releasePointerCapture(upEvt.pointerId);
                            }
                            window.setTimeout(() => {
                              isDraggingDestSvgRef.current = false;
                            }, 0);
                          }
                        : undefined
                    }
                    onClick={() => {
                      if (!isTracingRoute && !svgPanRef.current?.moved) {
                        setInspectedStop(stop);
                        if (window.innerWidth < 960) {
                          onRequestMinimizeDock?.("inspect");
                        }
                      }
                    }}
                    data-testid={`map-hub-${stop.slug}`}
                  >
                  {isOrigin || isDest ? (
                    <circle
                      cx={projected.svgX}
                      cy={projected.svgY}
                      r={14}
                      fill={isOrigin ? "var(--accent-emerald-soft)" : "var(--accent-amber-soft)"}
                    />
                  ) : null}

                  <circle
                    cx={projected.svgX}
                    cy={projected.svgY}
                    r={radius}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={isOrigin || isDest ? 2.4 : 1.8}
                  />

                  {chosenLabelBox ? (
                    <g aria-hidden="true">
                      <rect
                        x={chosenLabelBox.lx}
                        y={chosenLabelBox.ly}
                        width={pillW}
                        height={pillH}
                        rx={6}
                        fill="var(--map-label-bg)"
                        stroke={
                          isOrigin
                            ? "var(--accent-emerald)"
                            : isDest
                              ? "var(--accent-amber)"
                              : "var(--border-hairline)"
                        }
                        strokeWidth="1"
                      />
                      <text
                        x={chosenLabelBox.lx + 6.5}
                        y={chosenLabelBox.ly + 13}
                        fontSize="10.5"
                        fontWeight={isOrigin || isDest || isMajor ? "700" : "600"}
                        fill="var(--ink-primary)"
                      >
                        {shortLabel}
                      </text>
                    </g>
                  ) : null}
                </g>
              );
            })}

            {/* Live Commuter Route-Trace Draft Overlay */}
            {isTracingRoute && traceDraftPreviewCoords.length >= 2 ? (
              <path
                d={formatSmoothPath(traceDraftPreviewCoords)}
                fill="none"
                stroke="var(--accent-amber)"
                strokeWidth="4"
                strokeDasharray="6 6"
                strokeLinecap="round"
                strokeLinejoin="round"
                data-testid="trace-draft-svg-path"
              />
            ) : null}
            {isTracingRoute
              ? tracedWaypoints.map(([lon, lat], idx) => {
                  const pt = projectToSvg(lon, lat);
                  return (
                    <circle
                      key={`trace-pt-${idx}`}
                      cx={pt.svgX}
                      cy={pt.svgY}
                      r={6}
                      fill="var(--accent-amber)"
                      stroke="#fffdf8"
                      strokeWidth="2"
                    />
                  );
                })
              : null}
          </svg>

          {/* Diagram Zoom & Reset Controls */}
          <div className="map-zoom-controls" role="group" aria-label="Zoom diagram">
            <button
              type="button"
              className="hud-seg-btn"
              aria-label="Zoom in"
              onClick={() =>
                setCamera((curr) => ({ ...curr, zoom: Math.min(3.5, Number((curr.zoom * 1.25).toFixed(2))) }))
              }
            >
              <IconPlus size={14} />
            </button>
            <button
              type="button"
              className="hud-seg-btn"
              aria-label="Zoom out"
              onClick={() =>
                setCamera((curr) => ({ ...curr, zoom: Math.max(0.85, Number((curr.zoom / 1.25).toFixed(2))) }))
              }
            >
              <IconMinus size={14} />
            </button>
            {camera.zoom !== 1 || camera.panX !== 0 || camera.panY !== 0 ? (
              <button
                type="button"
                className="hud-seg-btn"
                onClick={() => setCamera({ zoom: 1, panX: 0, panY: 0 })}
              >
                Reset
              </button>
            ) : null}
          </div>
        </>
      )}

      {/* Interactive Route-Line Tracing Toolbar */}
      {isTracingRoute && editableTransitLeg ? (
        <div className="trace-editor-bar" role="region" aria-label="Trace route line on map" data-testid="trace-editor-bar">
          {transitLegs.length > 1 ? (
            <div className="chip-row" role="group" aria-label="Choose route leg to edit">
              {transitLegs.map((leg, idx) => (
                <button
                  key={`${leg.originSlug}-${leg.destinationSlug}-${idx}`}
                  type="button"
                  className="chip"
                  aria-pressed={editableLegIndex === idx}
                  onClick={() => {
                    setEditableLegIndex(idx);
                    setTracedWaypoints([]);
                    setEditedDestCoord(null);
                    setIsMovingDestination(false);
                    setSnappedDraftCoords(null);
                  }}
                >
                  Leg {idx + 1}
                </button>
              ))}
            </div>
          ) : null}
          <span className="tabular-nums" style={{ fontSize: "0.79rem", fontWeight: 600 }}>
            {isSnappingPreview
              ? "Snapping..."
              : isMovingDestination
                ? "Tap new end"
                : editedDestCoord && tracedWaypoints.length === 0
                  ? "End moved"
                  : `Tap route (${tracedWaypoints.length})`}
          </span>
          <button
            type="button"
            className="chip"
            aria-pressed={isMovingDestination}
            onClick={() => setIsMovingDestination((curr) => !curr)}
            data-testid="trace-move-dest-btn"
          >
            {isMovingDestination ? "Tap Map for End" : "Move End"}
          </button>
          <button
            type="button"
            className="chip"
            aria-pressed={snapTraceToRoads}
            onClick={() => setSnapTraceToRoads((curr) => !curr)}
          >
            Snap to streets
          </button>
          <button
            type="button"
            className="btn btn-pill"
            disabled={(tracedWaypoints.length === 0 && editedDestCoord === null) || isSavingTrace}
            onClick={() => {
              if (tracedWaypoints.length > 0) {
                setTracedWaypoints((curr) => curr.slice(0, -1));
              } else {
                setEditedDestCoord(null);
              }
              setSnappedDraftCoords(null);
            }}
          >
            Undo
          </button>
          <button
            type="button"
            className="btn btn-pill"
            disabled={isSavingTrace}
            onClick={() => {
              setIsTracingRoute(false);
              setTracedWaypoints([]);
              setEditedDestCoord(null);
              setIsMovingDestination(false);
              setSnappedDraftCoords(null);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary btn-pill"
            disabled={(tracedWaypoints.length === 0 && editedDestCoord === null) || isSavingTrace}
            onClick={() => void handleSaveTrace()}
            data-testid="save-traced-route-btn"
          >
            {isSavingTrace ? "Saving..." : "Save Line"}
          </button>
        </div>
      ) : null}

      {/* Selected Stop Card */}
      {inspectedStop ? (
        <div className="map-inspector-banner" data-testid="hub-inspector-banner">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.5rem",
            }}
          >
            <div>
              <strong style={{ fontSize: "0.9rem" }}>{inspectedStop.name}</strong>
              <span className="suggestion-zone" style={{ marginLeft: "0.45rem" }}>
                {inspectedStop.zone_name}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-icon"
              aria-label="Close stop card"
              onClick={() => setInspectedStop(null)}
            >
              <IconClose size={15} />
            </button>
          </div>
          <p style={{ margin: "0.3rem 0 0.55rem", color: "var(--ink-secondary)" }}>
            {inspectedStop.boarding_hint}
          </p>
          <div className="chip-row">
            {onPickOrigin ? (
              <button
                type="button"
                className="chip"
                onClick={() => {
                  onPickOrigin(inspectedStop.name);
                  setInspectedStop(null);
                }}
              >
                Start Here
              </button>
            ) : null}
            {onPickDestination ? (
              <button
                type="button"
                className="chip"
                onClick={() => {
                  onPickDestination(inspectedStop.name);
                  setInspectedStop(null);
                }}
              >
                <span>Go Here</span>
                <IconArrowRight size={12} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
