import {
  buildSignedRequestHeaders,
  clearRegisteredDeviceId,
  getOrCreateAnonymousIdentity,
  saveRegisteredDeviceId,
  type AnonymousDeviceIdentity,
} from "../storage/anonymous_identity";
import {
  enqueueOfflineMutation,
  listQueuedMutations,
  removeQueuedMutation,
} from "../storage/offline_store";
import type {
  CompiledCityPack,
  LiveQuestionState,
  PendingSurveyItem,
  RecordedGpsPoint,
  TimeBucket,
  TripCondition,
  UserPreferences,
  VehicleMode,
} from "../types";

const REQUEST_TIMEOUT_MS = 8_000;
const RAW_API_BASE_URL =
  ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "").trim();
const API_BASE_URL = RAW_API_BASE_URL.replace(/\/+$/, "");

export function resolveApiUrl(path: string): string {
  if (!API_BASE_URL || /^https?:\/\//i.test(path)) {
    return path;
  }
  return `${API_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

export interface TripSubmitInput {
  readonly origin_label: string;
  readonly destination_label: string;
  readonly vehicle_mode: VehicleMode;
  readonly fare_amount: number;
  readonly currency_code: string;
  readonly time_bucket: TimeBucket;
  readonly condition: TripCondition;
  readonly boarding_tip?: string;
  readonly driver_callout?: string;
  readonly origin_latitude?: number;
  readonly origin_longitude?: number;
  readonly destination_latitude?: number;
  readonly destination_longitude?: number;
  readonly trace_points?: readonly RecordedGpsPoint[];
  readonly gpx_xml?: string;
}

export interface AskQuestionInput {
  readonly pack_id: string;
  readonly origin_label: string;
  readonly destination_label: string;
  readonly origin_latitude: number;
  readonly origin_longitude: number;
  readonly destination_latitude: number;
  readonly destination_longitude: number;
  readonly target_zone_slugs: readonly string[];
}

export interface SurveyAnswerInput {
  readonly is_skipped: boolean;
  readonly fare_amount?: number;
  readonly vehicle_mode?: VehicleMode;
  readonly condition: TripCondition;
  readonly landmark_tip?: string;
}

class ClientValidationError extends Error {}

async function fetchWithTimeout(input: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timerId = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(resolveApiUrl(input), { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timerId);
  }
}

let inFlightRegistration: Promise<AnonymousDeviceIdentity> | null = null;

export async function ensureRegisteredIdentity(forceRefresh = false): Promise<AnonymousDeviceIdentity> {
  if (!forceRefresh && inFlightRegistration) {
    return inFlightRegistration;
  }
  const runRegistration = async (): Promise<AnonymousDeviceIdentity> => {
    const identity = forceRefresh
      ? await clearRegisteredDeviceId()
      : await getOrCreateAnonymousIdentity();
    if (identity.deviceId) {
      return identity;
    }
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Africa/Lagos";
    const response = await fetchWithTimeout("/api/v1/devices/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        public_key_pem: identity.publicKeyPem,
        timezone,
      }),
    });
    if (!response.ok) {
      throw new Error(`Device registration failed (${response.status})`);
    }
    const payload = (await response.json()) as { device_id: string };
    return saveRegisteredDeviceId(payload.device_id);
  };

  inFlightRegistration = runRegistration().finally(() => {
    inFlightRegistration = null;
  });
  return inFlightRegistration;
}

/**
 * Execute a signed API call with automatic 401 self-healing if the server DB was reset.
 */
async function signedFetch(
  method: "GET" | "POST" | "PATCH",
  path: string,
  bodyJson: string,
  idempotencyKey?: string,
): Promise<Response> {
  let identity = await ensureRegisteredIdentity(false);
  let headers = await buildSignedRequestHeaders(identity, method, path, bodyJson, idempotencyKey);
  let response = await fetchWithTimeout(path, {
    method,
    headers,
    body: method === "GET" ? undefined : bodyJson,
  });
  if (response.status === 401) {
    identity = await ensureRegisteredIdentity(true);
    headers = await buildSignedRequestHeaders(identity, method, path, bodyJson, idempotencyKey);
    response = await fetchWithTimeout(path, {
      method,
      headers,
      body: method === "GET" ? undefined : bodyJson,
    });
  }
  return response;
}

export async function fetchVapidPublicKey(): Promise<string> {
  const response = await fetchWithTimeout("/api/v1/devices/vapid-public-key");
  if (!response.ok) {
    throw new Error(`Unable to fetch VAPID key (${response.status})`);
  }
  const payload = (await response.json()) as { vapid_public_key: string };
  return payload.vapid_public_key;
}

export async function syncCityPacksFromServer(
  existingPacks: readonly CompiledCityPack[],
): Promise<CompiledCityPack[]> {
  const listResponse = await fetchWithTimeout("/api/v1/packs");
  if (!listResponse.ok) {
    throw new Error(`Failed to fetch pack catalog (${listResponse.status})`);
  }
  const rawCatalog = (await listResponse.json()) as unknown;
  if (!Array.isArray(rawCatalog)) {
    throw new Error("Invalid pack catalog response");
  }
  const catalog = rawCatalog as { pack_id: string }[];
  const existingById = new Map(existingPacks.map((pack) => [pack.pack_id, pack]));
  const updatedPacks: CompiledCityPack[] = [];
  for (const entry of catalog) {
    const cached = existingById.get(entry.pack_id);
    const headers: Record<string, string> = {};
    if (cached?.etag) {
      headers["If-None-Match"] = cached.etag;
    }
    const bundleResponse = await fetchWithTimeout(`/api/v1/packs/${entry.pack_id}/bundle`, {
      headers,
    });
    if (bundleResponse.status === 304 && cached) {
      updatedPacks.push(cached);
      continue;
    }
    if (bundleResponse.ok) {
      const bundle = (await bundleResponse.json()) as CompiledCityPack;
      const etag = bundleResponse.headers.get("etag") ?? undefined;
      updatedPacks.push({ ...bundle, etag });
    }
  }
  return updatedPacks;
}

export async function syncDevicePresence(
  preferences: UserPreferences,
  recentH3Cells?: readonly string[],
  pushSubscription?: PushSubscriptionJSON | null,
): Promise<void> {
  const bodyObj: Record<string, unknown> = {
    commute_zone_slugs: [...preferences.commuteZoneSlugs],
    quiet_hours_start: preferences.quietHoursStart,
    quiet_hours_end: preferences.quietHoursEnd,
    weekly_survey_cap: preferences.weeklySurveyCap,
    is_surveys_paused: preferences.isSurveysPaused,
  };
  if (recentH3Cells && recentH3Cells.length > 0) {
    bodyObj.recent_h3_cells = [...recentH3Cells];
  }
  if (pushSubscription?.endpoint && pushSubscription.keys?.p256dh && pushSubscription.keys?.auth) {
    bodyObj.push_subscription = {
      endpoint: pushSubscription.endpoint,
      keys: {
        p256dh: pushSubscription.keys.p256dh,
        auth: pushSubscription.keys.auth,
      },
    };
  }
  const response = await signedFetch("PATCH", "/api/v1/devices/presence", JSON.stringify(bodyObj));
  if (!response.ok) {
    throw new Error(`Presence sync failed (${response.status})`);
  }
}

export async function submitTripOrQueueOffline(
  payload: TripSubmitInput,
): Promise<{ queuedOffline: boolean; matchedCorridorSlug: string | null }> {
  const idempotencyKey = crypto.randomUUID();
  const bodyJson = JSON.stringify(payload);
  try {
    const response = await signedFetch("POST", "/api/v1/trips", bodyJson, idempotencyKey);
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      let detail = "Please check the route and fare fields and try again.";
      try {
        const errBody = (await response.json()) as { error?: { message?: string } };
        if (errBody.error?.message) {
          detail = errBody.error.message;
        }
      } catch {
        // Use fallback detail
      }
      throw new ClientValidationError(detail);
    }
    if (!response.ok) {
      throw new Error(`Trip submission failed (${response.status})`);
    }
    const result = (await response.json()) as { matched_corridor_slug: string | null };
    return { queuedOffline: false, matchedCorridorSlug: result.matched_corridor_slug };
  } catch (error) {
    if (error instanceof ClientValidationError) {
      throw error;
    }
    await enqueueOfflineMutation({
      idempotencyKey,
      method: "POST",
      path: "/api/v1/trips",
      bodyJson,
      queuedAtIso: new Date().toISOString(),
      label: `${payload.origin_label} to ${payload.destination_label} (${payload.fare_amount})`,
    });
    return { queuedOffline: true, matchedCorridorSlug: null };
  }
}

export async function askLiveFareQuestion(payload: AskQuestionInput): Promise<LiveQuestionState> {
  const bodyJson = JSON.stringify(payload);
  const response = await signedFetch("POST", "/api/v1/questions", bodyJson);
  if (!response.ok) {
    throw new Error(`Failed to post fare question (${response.status})`);
  }
  const created = (await response.json()) as {
    question_id: string;
    asker_device_id?: string;
    status: string;
    dispatched_count: number;
    expires_at: string;
    cached_summary: LiveQuestionState["cached_summary"];
    analysis: LiveQuestionState["analysis"];
  };
  return {
    question_id: created.question_id,
    asker_device_id: created.asker_device_id,
    pack_id: payload.pack_id,
    origin_label: payload.origin_label,
    destination_label: payload.destination_label,
    status: created.status,
    dispatched_count: created.dispatched_count,
    received_response_count: 0,
    expires_at: created.expires_at,
    cached_summary: created.cached_summary,
    analysis: created.analysis,
  };
}

function isValidLiveQuestionPayload(payload: unknown): payload is LiveQuestionState {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Partial<LiveQuestionState>;
  return (
    typeof record.question_id === "string" &&
    record.question_id.length > 0 &&
    typeof record.origin_label === "string" &&
    typeof record.destination_label === "string"
  );
}

export async function fetchMyLatestQuestion(): Promise<LiveQuestionState | null> {
  try {
    const response = await signedFetch("GET", "/api/v1/questions/mine", "");
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as unknown;
    return isValidLiveQuestionPayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function fetchOpenCommunityQuestions(): Promise<LiveQuestionState[]> {
  try {
    const identity = await getOrCreateAnonymousIdentity();
    const query = identity.deviceId ? `?exclude_device_id=${encodeURIComponent(identity.deviceId)}` : "";
    const response = await fetchWithTimeout(`/api/v1/questions${query}`);
    if (!response.ok) {
      return [];
    }
    return (await response.json()) as LiveQuestionState[];
  } catch {
    return [];
  }
}

export async function replyToOpenQuestion(
  questionId: string,
  payload: SurveyAnswerInput,
): Promise<LiveQuestionState> {
  const response = await signedFetch(
    "POST",
    `/api/v1/questions/${questionId}/reply`,
    JSON.stringify(payload),
  );
  if (!response.ok) {
    throw new Error(`Could not send fare reply (${response.status})`);
  }
  return (await response.json()) as LiveQuestionState;
}

export async function fetchQuestionStatus(questionId: string): Promise<LiveQuestionState> {
  const response = await fetchWithTimeout(`/api/v1/questions/${questionId}`);
  if (!response.ok) {
    throw new Error(`Unable to fetch question status (${response.status})`);
  }
  const parsed = (await response.json()) as unknown;
  if (!isValidLiveQuestionPayload(parsed)) {
    throw new Error("Invalid question status payload");
  }
  return parsed;
}

export async function fetchPendingSurveys(): Promise<PendingSurveyItem[]> {
  const response = await signedFetch("GET", "/api/v1/surveys/pending", "");
  if (!response.ok) {
    return [];
  }
  return (await response.json()) as PendingSurveyItem[];
}

export async function submitSurveyAnswerOrQueue(
  dispatchId: string,
  payload: SurveyAnswerInput,
): Promise<{ queuedOffline: boolean }> {
  const path = `/api/v1/surveys/${dispatchId}/respond`;
  const idempotencyKey = crypto.randomUUID();
  const bodyJson = JSON.stringify(payload);
  try {
    const response = await signedFetch("POST", path, bodyJson, idempotencyKey);
    if (!response.ok) {
      throw new Error(`Survey submission failed (${response.status})`);
    }
    return { queuedOffline: false };
  } catch {
    await enqueueOfflineMutation({
      idempotencyKey,
      method: "POST",
      path,
      bodyJson,
      queuedAtIso: new Date().toISOString(),
      label: `Fare answer (${dispatchId.slice(0, 8)})`,
    });
    return { queuedOffline: true };
  }
}

export async function flushOfflineOutbox(): Promise<number> {
  const queued = await listQueuedMutations();
  if (queued.length === 0) {
    return 0;
  }
  let flushedCount = 0;
  for (const mutation of queued) {
    try {
      const response = await signedFetch(
        mutation.method,
        mutation.path,
        mutation.bodyJson,
        mutation.idempotencyKey,
      );
      if (response.ok || response.status === 409 || (response.status >= 400 && response.status < 500)) {
        await removeQueuedMutation(mutation.idempotencyKey);
        if (response.ok || response.status === 409) {
          flushedCount += 1;
        }
      }
    } catch {
      break;
    }
  }
  return flushedCount;
}

export interface RouteTraceEditInput {
  readonly corridor_slug?: string | null;
  readonly origin_label: string;
  readonly destination_label: string;
  readonly origin_coords?: readonly [number, number];
  readonly destination_coords?: readonly [number, number];
  readonly waypoints: readonly (readonly [number, number])[];
  readonly snap_to_roads: boolean;
}

export interface RouteTraceEditResult {
  readonly corridor_slug: string;
  readonly pack_id: string;
  readonly origin_slug: string;
  readonly destination_slug: string;
  readonly coordinates: readonly (readonly [number, number])[];
  readonly pinged_commuter_count: number;
  readonly updated_at: string;
}

export interface AreaRouteUpdateNotice {
  readonly corridor_slug: string;
  readonly pack_id: string;
  readonly origin_name: string;
  readonly destination_name: string;
  readonly updated_at: string;
}

export async function submitTracedRouteEdit(
  payload: RouteTraceEditInput,
): Promise<RouteTraceEditResult> {
  const response = await signedFetch(
    "POST",
    "/api/v1/routes/trace-edit",
    JSON.stringify({
      corridor_slug: payload.corridor_slug ?? null,
      origin_label: payload.origin_label,
      destination_label: payload.destination_label,
      origin_coords: payload.origin_coords ? [payload.origin_coords[0], payload.origin_coords[1]] : null,
      destination_coords: payload.destination_coords
        ? [payload.destination_coords[0], payload.destination_coords[1]]
        : null,
      waypoints: payload.waypoints.map(([lon, lat]) => [lon, lat]),
      snap_to_roads: payload.snap_to_roads,
    }),
  );
  if (!response.ok) {
    throw new Error(`Could not save traced route (${response.status})`);
  }
  return (await response.json()) as RouteTraceEditResult;
}

export async function fetchRecentAreaRouteUpdates(
  zoneSlugs: readonly string[],
): Promise<AreaRouteUpdateNotice[]> {
  try {
    const query =
      zoneSlugs.length > 0 ? `?zones=${encodeURIComponent(zoneSlugs.join(","))}` : "";
    const response = await fetchWithTimeout(`/api/v1/routes/updates${query}`);
    if (!response.ok) {
      return [];
    }
    return (await response.json()) as AreaRouteUpdateNotice[];
  } catch {
    return [];
  }
}
