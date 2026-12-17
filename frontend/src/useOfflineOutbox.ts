import { useEffect, useRef, useState } from "react";
import { flushOfflineOutbox } from "./api/client";
import { listQueuedMutations, removeQueuedMutation, type QueuedMutation } from "./storage/offline_store";

const FIRST_RETRY_MS = 5_000;
const MAX_RETRIES = 5;
const JITTER_FRACTION = 0.2;
const MAX_TIMEOUT_MS = 2_147_483_647;

export function useOfflineOutbox(
  isInitialized: boolean,
  isOnline: boolean,
  notify: (message: string) => void,
) {
  const [reports, setReports] = useState<QueuedMutation[]>([]);
  const [isRetrying, setRetrying] = useState(false);
  const [revision, setRevision] = useState(0);
  const deferFirstAttempt = useRef(false);
  const refreshOutbox = (): void => setRevision((current) => current + 1);
  const onQueued = (): void => {
    deferFirstAttempt.current = isOnline;
    refreshOutbox();
  };

  useEffect(() => {
    if (!isInitialized) return;
    const controller = new AbortController();
    const update = (queued: QueuedMutation[], isScheduled: boolean): void => {
      setReports(queued);
      setRetrying(isScheduled);
    };
    const firstAttempt = deferFirstAttempt.current ? 1 : 0;
    deferFirstAttempt.current = false;
    void monitorQueue(controller.signal, isOnline, update, notify, firstAttempt);
    return () => controller.abort();
  }, [isInitialized, isOnline, notify, revision]);

  async function dismissRejected(report: QueuedMutation): Promise<void> {
    if (!report.rejectionStatus) return;
    try {
      await removeQueuedMutation(report.idempotencyKey);
      setReports((current) => current.filter((entry) => entry.idempotencyKey !== report.idempotencyKey));
    } catch {
      notify("Could not remove this report from the device.");
    }
  }

  const rejected = reports.filter((report) => report.rejectionStatus);
  return { queuedCount: reports.length - rejected.length, rejected, dismissRejected, isRetrying, refreshOutbox, onQueued };
}

async function monitorQueue(
  signal: AbortSignal,
  isOnline: boolean,
  update: (queued: QueuedMutation[], isScheduled: boolean) => void,
  notify: (message: string) => void,
  firstAttempt: number,
): Promise<void> {
  try {
    let queued = await listQueuedMutations();
    for (let attempt = firstAttempt; !signal.aborted; attempt += 1) {
      const pending = queued.filter((report) => !report.rejectionStatus);
      const shouldRetry = isOnline && pending.length > 0 && attempt <= MAX_RETRIES;
      update(queued, shouldRetry);
      if (!shouldRetry) return;
      const delay = retryDelay(pending, attempt);
      if (delay > 0) await waitForRetry(delay, signal);
      if (signal.aborted) return;
      const sent = await flushOfflineOutbox();
      const previous = queued;
      queued = await listQueuedMutations();
      if (!signal.aborted) announceChanges(sent, previous, queued, notify);
    }
  } catch {
    if (!signal.aborted) notify("Could not access saved reports. Check your browser storage.");
  }
}

function retryDelay(pending: QueuedMutation[], attempt: number): number {
  const firstDeadline = Math.min(...pending.map((report) => report.retryAfterMs ?? 0));
  const backoff = attempt === 0 ? 0 : FIRST_RETRY_MS * 2 ** (attempt - 1);
  const jitter = Math.random() * JITTER_FRACTION * backoff;
  return Math.min(MAX_TIMEOUT_MS, Math.max(firstDeadline - Date.now(), backoff + jitter));
}

function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delay);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function announceChanges(
  sent: number, previous: QueuedMutation[], queued: QueuedMutation[], notify: (message: string) => void,
): void {
  if (sent > 0) notify(`Sent ${sent} saved report${sent === 1 ? "" : "s"}.`);
  const rejectedBefore = previous.filter((report) => report.rejectionStatus).length;
  if (queued.filter((report) => report.rejectionStatus).length > rejectedBefore) {
    notify("Some saved reports were rejected. Review them in Settings.");
  }
}
