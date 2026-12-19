import { MAX_SNAPPED_WAYPOINTS } from "../domain/route_trace";
import type { RouteLegOption } from "../types";
import type { useTraceEditor } from "./useTraceEditor";

type Editor = ReturnType<typeof useTraceEditor>;

interface ToolbarProps {
  readonly editor: Editor;
  readonly legs: readonly RouteLegOption[];
  readonly isOnline: boolean;
}

export function TraceToolbar({ editor, legs, isOnline }: ToolbarProps) {
  const { preview, moving, saving, snap } = editor;
  const error = editor.saveError ?? preview.error;
  const hint = error ?? editHint(editor, isOnline);
  return (
    <div className="trace-editor-bar" role="region" aria-label="Trace route line on map" data-testid="trace-editor-bar">
      {legs.length > 1 && (
        <div className="chip-row" role="group" aria-label="Choose route leg to edit">
          {legs.map((leg, index) => (
            <button key={`${leg.originSlug}-${leg.destinationSlug}-${index}`} type="button" className="chip"
              disabled={saving} aria-pressed={editor.index === index} onClick={() => editor.select(index)}
              title={`${leg.originName} to ${leg.destinationName}`}>Leg {index + 1}</button>
          ))}
        </div>
      )}
      <span className="trace-status tabular-nums" role="status">{editStatus(editor)}</span>
      <button type="button" className="chip" disabled={saving} aria-pressed={moving}
        onClick={editor.move} data-testid="trace-move-dest-btn">{moving ? "Tap Map for End" : "Move End"}</button>
      <button type="button" className="chip" disabled={saving || !editor.canToggleSnap}
        aria-pressed={snap} onClick={editor.toggleSnap}>Snap to streets</button>
      <button type="button" className="btn btn-pill" disabled={!editor.canUndo || saving} onClick={editor.undo}>Undo</button>
      <button type="button" className="btn btn-pill" disabled={saving} onClick={editor.toggle}>Cancel</button>
      {preview.retry && <button type="button" className="btn btn-pill" onClick={preview.retry}>Retry snap</button>}
      <button type="button" className="btn btn-primary btn-pill" disabled={!editor.canSave}
        onClick={() => void editor.save()} data-testid="save-traced-route-btn">
        {saving ? "Saving..." : snap ? "Save Line" : "Save manual line"}
      </button>
      {hint && <div className="trace-hint" role={error ? "alert" : "status"}>{hint}</div>}
    </div>
  );
}

function editStatus({ preview, moving, waypoints, end }: Editor): string {
  if (moving) return "Tap new end";
  if (preview.pending) return "Snapping...";
  if (preview.snapped) return waypoints.length ? `Snapped · ${waypoints.length} point${waypoints.length === 1 ? "" : "s"}` : "End snapped";
  if (end && !waypoints.length) return "End moved";
  return `Tap route (${waypoints.length})`;
}

function editHint({ waypoints, limit, snap }: Editor, isOnline: boolean): string | null {
  if (waypoints.length >= limit) return `${limit} waypoints reached. Undo the last point to change it.`;
  if (!isOnline) return "Offline · Manual edits stay on this device.";
  if (waypoints.length > MAX_SNAPPED_WAYPOINTS) return `Snap to streets accepts up to ${MAX_SNAPPED_WAYPOINTS} waypoints.`;
  return snap ? null : "Manual line · Points are joined without following roads.";
}
