import { useEffect, useMemo, useState } from "react";
import { snapWaypointsToStreets, type LonLatPair, type RoadPreview } from "../api/road_snapper";
import { MAX_OFFSET_METERS } from "../domain/road_sections";

type Path = readonly LonLatPair[];
const NO_LINE: Path = [];
const DEBOUNCE_MS = 130;

export function useTracePreview(points: Path, snap: boolean, online: boolean, dragging: boolean) {
  const [attempt, setAttempt] = useState(0);
  const enabled = snap && online && !dragging && points.length >= 2;
  const request = useMemo(() => enabled ? { points, attempt } : null, [enabled, points, attempt]);
  const [completed, setCompleted] = useState<{ request: typeof request; result: RoadPreview } | null>(null);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const receive = (result: RoadPreview) => {
      if (!controller.signal.aborted) setCompleted({ request, result });
    };
    const timer = window.setTimeout(() => {
      void snapWaypointsToStreets(request.points, controller.signal).then(receive, () => {
        receive({ didSnap: false, coordinates: NO_LINE });
      });
    }, DEBOUNCE_MS);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [request]);

  // Never expose the last successful line for even one render of a different draft.
  const result = request && completed?.request === request ? completed.result : null;
  const snapped = !!result?.didSnap && !result.roadSection && result.coordinates.length >= 2;
  const pending = !!request && !result;
  const coordinates = snap ? (snapped ? result.coordinates : NO_LINE) : points;
  const error = previewError(points, snap, online, snapped ? null : result);
  const retry = result && !snapped && !result.failureReason ? () => setAttempt((count) => count + 1) : null;
  return { coordinates, pending, snapped, error, retry, canSave: !dragging && coordinates.length >= 2 && !error };
}

function previewError(points: Path, snap: boolean, online: boolean, failure: RoadPreview | null): string | null {
  if (points.length === 1) return "Choose two different points for this route.";
  if (snap && !online) return "Offline. Reconnect or turn off Snap to streets to save on this device.";
  if (!failure) return null;
  if (failure.failureReason === "no_route") return "No road connects these points. Change the route or turn off Snap to streets.";
  if (failure.failureReason !== "no_segment") return "Street snapping is unavailable. Retry or turn off Snap to streets.";
  const index = failure.unmatchedWaypoint;
  const which = index === 0 ? "the start pin" : index === points.length - 1 ? "the end pin"
    : index === undefined ? "a route point" : `waypoint ${index}`;
  const hint = index === 0 ? "Change the start" : index === points.length - 1 ? "Move the end" : "Adjust the route";
  return `No mapped road within ${MAX_OFFSET_METERS} m of ${which}. ${hint} or turn off Snap to streets.`;
}
