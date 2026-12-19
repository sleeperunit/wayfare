import type { Map, MapLayerMouseEvent, MapLayerTouchEvent, MapMouseEvent, MapTouchEvent } from "maplibre-gl";
import type { RefObject } from "react";
import type { LonLatPair } from "../api/road_snapper";
import type { useTraceEditor } from "./useTraceEditor";

type MapGesture = MapMouseEvent | MapTouchEvent;
type Editor = ReturnType<typeof useTraceEditor>;

/** Installed once per map. Read the current draft, not the one present at map load. */
export function bindStreetEdits(map: Map, editor: RefObject<Editor>): () => void {
  let drag: { restorePan: boolean; last: MapGesture; end: LonLatPair | null } | null = null;
  let clickGuard: { point: MapGesture["point"]; until: number } | null = null;

  function begin(event: MapLayerMouseEvent | MapLayerTouchEvent) {
    if (drag || !editor.current.active || editor.current.saving) return;
    if (!event.features?.some((feature) => feature.properties.isTraceEnd)) return;
    if ("points" in event ? event.points.length !== 1 : event.originalEvent.button !== 0) return;
    event.preventDefault();
    drag = { restorePan: map.dragPan.isEnabled(), last: event, end: null };
    if (drag.restorePan) map.dragPan.disable();
    map.getCanvas().style.cursor = "grabbing";
    window.addEventListener("mouseup", finish);
    window.addEventListener("touchend", finish);
    window.addEventListener("touchcancel", cancel);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
  }

  function move(event: MapGesture) {
    if (!drag) return;
    if ("points" in event && event.points.length !== 1) return cancel();
    drag.last = event;
    drag.end = coordinate(event);
    editor.current.drag(drag.end);
  }

  function release(commit: boolean) {
    if (!drag) return;
    const { restorePan, last, end } = drag;
    drag = null;
    window.removeEventListener("mouseup", finish);
    window.removeEventListener("touchend", finish);
    window.removeEventListener("touchcancel", cancel);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("blur", cancel);
    if (restorePan) map.dragPan.enable();
    map.getCanvas().style.cursor = "";
    // A touch release may also generate a delayed synthetic click at the drop point.
    if (commit) clickGuard = { point: last.point, until: performance.now() + 400 };
    editor.current.drop(commit ? end : null);
  }

  function finish() { release(true); }
  function cancel() { release(false); }

  map.on("click", (event) => {
    if (!editor.current.active || editor.current.saving || drag) return;
    const guard = clickGuard;
    clickGuard = null;
    if (guard && performance.now() < guard.until &&
      Math.hypot(event.point.x - guard.point.x, event.point.y - guard.point.y) <= 10) return;
    editor.current.add(coordinate(event));
  });
  map.on("mousedown", "wayfare-stops-circle", begin);
  map.on("touchstart", "wayfare-stops-circle", begin);
  map.on("mousemove", move);
  map.on("touchmove", move);
  map.on("mouseup", finish);
  map.on("touchend", finish);
  map.on("touchcancel", cancel);
  return () => { cancel(); clickGuard = null; };
}

function coordinate({ lngLat }: MapGesture): LonLatPair {
  const { lng, lat } = Math.abs(lngLat.lng) > 180 ? lngLat.wrap() : lngLat;
  return [Number(lng.toFixed(6)), Number(lat.toFixed(6))];
}
