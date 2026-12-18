import { useEffect, useRef, useState } from "react";
import { downloadStatePlaces, StaleDirectoryError } from "../api/place_directory";
import { placeCreditLabel } from "../domain/directory_places";
import { NIGERIA_STATES } from "../packs/nigeria_states";
import { listSavedDirectories, removeOfflinePlaces, type SavedDirectory } from "../storage/offline_places";
import { Picker } from "./Picker";

export function OfflinePlaces() {
  const [state, setState] = useState(NIGERIA_STATES[0]!.code);
  const { directories, action, status, download, cancel, remove } = useDirectories(state);
  const saved = directories?.find((directory) => directory.state === state);
  const isBusy = action !== null || !directories;
  return (
    <div className="field">
      <label htmlFor="offline-places-state">Offline places by state</label>
      <span className="field-hint">
        Search places and addresses without data. Street maps still need a connection.
      </span>
      <Picker id="offline-places-state" label="Offline places by state" placeholder="Find a state or the FCT"
        value={state} disabled={isBusy} onChange={setState}
        options={NIGERIA_STATES.map(({ code, label }) => ({
          code, label, badge: directories?.some((directory) => directory.state === code) ? "Saved" : undefined,
        }))} />
      {saved ? <details className="field-hint place-credits">
        <summary>
          {saved.count.toLocaleString()} {saved.count === 1 ? "place" : "places"} saved · {placeCreditLabel(saved.attributions)}
        </summary>
        <ul>{saved.attributions.map((credit) => <li key={credit}>{credit}</li>)}</ul>
      </details> : null}
      <details className="field-hint place-credits">
        <summary>How online search works</summary>
        <p>When results are limited, Photon also searches using your words and selected region, not your GPS location.</p>
        <a href="/place-sources.html" target="_blank" rel="noreferrer">Place sources and licences</a>
      </details>
      <div className="chip-row">
        <button type="button" className="btn" disabled={isBusy || !navigator.onLine} onClick={download}>
          {saved ? "Refresh places" : "Download places"}
        </button>
        {action === "download" ? <button type="button" className="btn" onClick={cancel}>Cancel download</button> : null}
        {saved ? <button type="button" className="btn" disabled={isBusy} onClick={remove}>Remove places</button> : null}
      </div>
      <span className="field-hint" role="status">{status || (!navigator.onLine && "Go online to download places.")}</span>
    </div>
  );
}

function useDirectories(state: string) {
  const [directories, setDirectories] = useState<SavedDirectory[] | null>(null);
  const [action, setAction] = useState<"download" | "remove" | null>(null);
  const [status, setStatus] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    let disposed = false;
    void listSavedDirectories().then(
      (saved) => { if (!disposed) setDirectories(saved); },
      () => { if (!disposed) setStatus("Offline place storage is unavailable on this device."); },
    );
    return () => { disposed = true; pending.current?.abort(); };
  }, []);
  useEffect(() => setStatus(""), [state]);

  async function run(action: "download" | "remove"): Promise<void> {
    if (pending.current || !directories) return;
    const controller = new AbortController();
    pending.current = controller;
    setAction(action);
    setStatus(action === "download" ? "Downloading places…" : "Removing places…");
    try {
      const remaining = directories.filter((directory) => directory.state !== state);
      if (action === "remove") await removeOfflinePlaces(state);
      else remaining.push(await downloadStatePlaces(state, controller.signal, (count) => {
        setStatus(`Downloading places… ${count.toLocaleString()} received`);
      }));
      setDirectories(remaining);
      setStatus(action === "remove" ? "Places removed." : "Download complete.");
    } catch (error) {
      setStatus(actionMessage(error, action, controller.signal.aborted));
    } finally {
      pending.current = null;
      setAction(null);
    }
  }

  return {
    directories, action, status, cancel: () => pending.current?.abort(),
    download: () => void run("download"), remove: () => void run("remove"),
  };
}

function actionMessage(error: unknown, action: string, cancelled: boolean): string {
  if (cancelled) return "Download cancelled. Saved places are unchanged.";
  if (action === "remove") return "Could not remove places. Try again.";
  if (error instanceof StaleDirectoryError) return error.message;
  return "Download failed. Saved places are unchanged. Check your connection and storage, then retry.";
}
