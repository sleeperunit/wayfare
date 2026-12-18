import { useEffect, useRef, useState, type FormEvent } from "react";
import { PLACE_REPORT_KINDS, submitPlaceReport, type PlaceReportInput } from "../api/client";
import { normalizePlaceText } from "../domain/place_matching";

interface PlaceReportProps {
  readonly latitude: number;
  readonly longitude: number;
  readonly isOnline: boolean;
}

const MAX_NAME_LENGTH = 128;

export function PlaceReport(props: PlaceReportProps) {
  const [status, setStatus] = useState<"closed" | "editing" | "sent">("closed");
  if (status === "sent") {
    return <span className="place-report-status" role="status">Place submitted for review.</span>;
  }
  return (
    <>
      {props.isOnline ? (
        <button
          type="button"
          className="chip place-report-trigger"
          aria-haspopup="dialog"
          onClick={() => setStatus("editing")}
        >
          Suggest a place
        </button>
      ) : null}
      {status === "editing" ? <ReportDialog {...props} onFinish={setStatus} /> : null}
    </>
  );
}

function ReportDialog(props: PlaceReportProps & {
  readonly onFinish: (status: "closed" | "sent") => void;
}) {
  const { latitude, longitude, isOnline, onFinish } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { submit, isSending, error, setError } = useReportSubmission(props, () => dialogRef.current?.close("sent"));
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="place-report-title"
      onCancel={(event) => { if (isSending) event.preventDefault(); }}
      onClose={(event) => onFinish(event.currentTarget.returnValue === "sent" ? "sent" : "closed")}
    >
      <form className="field place-report" autoComplete="off" onChange={() => setError("")} onSubmit={submit}>
        <h2 id="place-report-title">Suggest a place</h2>
        <span className="field-hint">
          This pin ({latitude.toFixed(5)}, {longitude.toFixed(5)}) and its names may become public after review.
          Don’t share private addresses or personal details.
        </span>
        <ReportFields disabled={isSending} />
        {!isOnline ? <span role="status">Reconnect to submit this place.</span> : null}
        {error ? <span role="alert">{error}</span> : null}
        <div className="chip-row">
          <button type="submit" className="btn btn-primary" disabled={isSending || !isOnline}>
            {isSending ? "Submitting…" : "Submit for review"}
          </button>
          <button type="button" className="btn" disabled={isSending} onClick={() => dialogRef.current?.close()}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}

function useReportSubmission({ latitude, longitude, isOnline }: PlaceReportProps, onSent: () => void) {
  const requestKeys = useRef(new Map<string, string>());
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSending || !isOnline) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const alternateName = String(fields.get("alias") ?? "").trim();
    const kind = PLACE_REPORT_KINDS.find((category) => category === fields.get("kind"));
    if (!kind || !isSearchableName(name) || (alternateName && !isSearchableName(alternateName))) {
      setError("Use printable names with at least two letters or numbers. The local name can be blank.");
      return;
    }
    const report: PlaceReportInput = { name, alternate_name: alternateName, kind, latitude, longitude };
    setIsSending(true);
    setError("");
    try {
      // A lost response may hide a successful write, even after an edit and undo.
      const payload = JSON.stringify(report);
      const key = requestKeys.current.get(payload) ?? crypto.randomUUID();
      requestKeys.current.set(payload, key);
      await submitPlaceReport(report, key);
      onSent();
    } catch {
      setError("Could not confirm submission. Check the names and your connection, then retry.");
      setIsSending(false);
    }
  }

  return { submit, isSending, error, setError };
}

function ReportFields({ disabled }: { readonly disabled: boolean }) {
  return (
    <>
      <label>
        Public place name
        <input name="name" required minLength={2} maxLength={MAX_NAME_LENGTH} disabled={disabled} />
      </label>
      <label>
        Local name (optional)
        <input name="alias" maxLength={MAX_NAME_LENGTH} disabled={disabled} />
      </label>
      <label>
        Place category
        <select name="kind" disabled={disabled}>
          {PLACE_REPORT_KINDS.map((kind) => (
            <option key={kind} value={kind}>{kind.replaceAll("_", " ")}</option>
          ))}
        </select>
      </label>
    </>
  );
}

function isSearchableName(name: string): boolean {
  // Python's str.isprintable() permits plain spaces but not other separators or control characters.
  return name.length <= MAX_NAME_LENGTH && !/[\p{C}\p{Z}]/u.test(name.replaceAll(" ", "")) &&
    normalizePlaceText(name).length >= 2;
}
