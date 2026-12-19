import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LonLatPair } from "../api/road_snapper";
import { MAX_MANUAL_WAYPOINTS, MAX_SNAPPED_WAYPOINTS, tracePath } from "../domain/route_trace";
import type { CorridorItem, RouteLegOption } from "../types";
import type { TracedRouteSavePayload } from "./TransitMap";
import { useTracePreview } from "./useTracePreview";

interface TraceOptions {
  readonly routeKey: string;
  readonly legs: readonly RouteLegOption[];
  readonly corridors: readonly CorridorItem[];
  readonly isOnline: boolean;
  readonly onSave?: (draft: TracedRouteSavePayload) => Promise<void>;
}

type Edit = { kind: "waypoint" | "end"; point: LonLatPair };

export function useTraceEditor({ routeKey, legs, corridors, isOnline, onSave }: TraceOptions) {
  // The display layer may finish refining a leg after the rider has already snapped an edit.
  const [selection, setSelection] = useState<{ index: number; leg: RouteLegOption } | null>(null);
  const [history, setHistory] = useState<Edit[]>([]);
  const [moving, setMoving] = useState(false);
  const [drag, setDrag] = useState<LonLatPair | null>(null);
  const [snap, setSnap] = useState(isOnline);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const inFlight = useRef<symbol | null>(null);
  const index = selection?.index ?? null;
  const leg = selection?.leg ?? legs[0];
  const active = selection !== null;
  const waypoints = useMemo(() => history.filter((edit) => edit.kind === "waypoint").map((edit) => edit.point), [history]);
  const end = drag ?? history.findLast((edit) => edit.kind === "end")?.point ?? null;
  const limit = snap ? MAX_SNAPPED_WAYPOINTS : MAX_MANUAL_WAYPOINTS;
  const points = useMemo(() => selection ? tracePath(selection.leg, waypoints, end, snap) : [], [selection, waypoints, end, snap]);
  const preview = useTracePreview(points, snap, isOnline, !!drag);
  const canSave = !!onSave && !saving && preview.canSave;

  useLayoutEffect(() => {
    reset(null);
    return () => { inFlight.current = null; };
  }, [routeKey]);

  function reset(next: number | null) {
    setSelection(next !== null && legs[next] ? { index: next, leg: legs[next] } : null);
    setHistory([]);
    setMoving(false);
    setDrag(null);
    setSaving(false);
    setSaveError(null);
  }

  function toggle() {
    if (inFlight.current) return;
    reset(active ? null : 0);
    if (!active) setSnap(isOnline);
  }

  function add(point: LonLatPair, isEnd = moving) {
    if (!active || inFlight.current) return;
    setSaveError(null);
    setMoving(false);
    setHistory((current) => {
      if (!isEnd && current.filter((edit) => edit.kind === "waypoint").length >= limit) return current;
      return [...current, { kind: isEnd ? "end" : "waypoint", point }];
    });
  }

  function drop(point: LonLatPair | null) {
    setDrag(null);
    setMoving(false);
    if (point) add(point, true);
  }

  function undo() {
    setMoving(false);
    setSaveError(null);
    setHistory((current) => current.slice(0, -1));
  }

  async function save() {
    if (!canSave || !onSave || !leg || inFlight.current) return;
    const token = Symbol();
    inFlight.current = token;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        corridorSlug: forwardCorridor(leg, corridors),
        originSlug: leg.originSlug, destinationSlug: leg.destinationSlug,
        originLabel: leg.originName, destinationLabel: leg.destinationName,
        originCoords: points[0]!, destinationCoords: points.at(-1)!, isDestinationEdited: end !== null,
        waypoints: points.slice(1, -1), preSnappedCoordinates: preview.coordinates, snapToRoads: snap,
      });
      if (inFlight.current === token) reset(null);
    } catch (error) {
      if (inFlight.current === token) {
        setSaveError(error instanceof Error ? error.message : "Could not save this line. Please try again.");
      }
    } finally {
      if (inFlight.current === token) {
        inFlight.current = null;
        setSaving(false);
      }
    }
  }

  return {
    active, leg, index, waypoints, end, limit, moving, snap, saving, preview, canSave, saveError,
    canUndo: history.length > 0, toggle, add, drop, undo, save,
    select: (next: number) => { if (index !== next) reset(next); },
    move: () => setMoving(!moving),
    drag: (point: LonLatPair) => { if (active && !inFlight.current) setDrag(point); },
    toggleSnap: () => { setSaveError(null); setSnap(!snap); },
    canToggleSnap: snap || (isOnline && waypoints.length <= MAX_SNAPPED_WAYPOINTS),
  };
}

function forwardCorridor(leg: RouteLegOption, corridors: readonly CorridorItem[]): string | null {
  // Reverse journeys and slices must never overwrite their parent corridor.
  return corridors.find((route) => route.slug === leg.corridorSlug && route.origin_slug === leg.originSlug &&
    route.destination_slug === leg.destinationSlug)?.slug ?? null;
}
