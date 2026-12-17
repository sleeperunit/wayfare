import {
  enqueueOfflineMutation, listQueuedMutations, removeQueuedMutation, type QueuedMutation,
} from "../storage/offline_store";

type SendMutation = (mutation: QueuedMutation) => Promise<Response>;
const RETRYABLE_CLIENT_ERRORS = new Set([401, 408, 425, 429]);
const MILLISECONDS_PER_SECOND = 1_000;
let pendingFlush: Promise<number> | null = null;

export async function sendOrQueue(
  path: string,
  bodyJson: string,
  label: string,
  send: SendMutation,
): Promise<Response | null> {
  const mutation: QueuedMutation = {
    idempotencyKey: crypto.randomUUID(), method: "POST", path, bodyJson,
    queuedAtIso: new Date().toISOString(), label,
  };
  const response = navigator.onLine ? await send(mutation).catch(() => null) : null;
  if (response?.ok) return response;
  if (response && isRejected(response)) {
    const body = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
    const detail = body?.error?.message;
    throw new Error(typeof detail === "string" ? detail : "Check the route and fare details and try again.");
  }
  await enqueueOfflineMutation(withRetryDeadline(mutation, response));
  return null;
}

export function flushQueuedReports(send: SendMutation): Promise<number> {
  pendingFlush ??= deliverReports(send).finally(() => { pendingFlush = null; });
  return pendingFlush;
}

async function deliverReports(send: SendMutation): Promise<number> {
  const queued = await listQueuedMutations();
  let sentCount = 0;
  for (const mutation of queued) {
    if (mutation.rejectionStatus || (mutation.retryAfterMs ?? 0) > Date.now()) continue;
    const response = await send(mutation).catch(() => null);
    if (!response) break;
    if (response.ok) {
      await removeQueuedMutation(mutation.idempotencyKey);
      sentCount += 1;
    } else if (isRejected(response)) {
      // Trip replays return 200. A 409 can mean an expired survey, not delivery.
      await enqueueOfflineMutation({ ...mutation, rejectionStatus: response.status });
    } else {
      await enqueueOfflineMutation(withRetryDeadline(mutation, response));
      break;
    }
  }
  return sentCount;
}

function isRejected(response: Response): boolean {
  return response.status >= 400 && response.status < 500 &&
    !RETRYABLE_CLIENT_ERRORS.has(response.status);
}

function withRetryDeadline(mutation: QueuedMutation, response: Response | null): QueuedMutation {
  const header = response?.headers.get("Retry-After");
  if (!header) return mutation;
  const deadline = /^\d+$/.test(header)
    ? Date.now() + Number(header) * MILLISECONDS_PER_SECOND
    : Date.parse(header);
  return Number.isFinite(deadline) ? { ...mutation, retryAfterMs: deadline } : mutation;
}
