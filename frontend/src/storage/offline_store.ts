import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { CompiledCityPack, UserPreferences } from "../types";

export interface QueuedMutation {
  readonly idempotencyKey: string;
  readonly method: "POST" | "PATCH";
  readonly path: string;
  readonly bodyJson: string;
  readonly queuedAtIso: string;
  readonly label: string;
  readonly rejectionStatus?: number;
  readonly retryAfterMs?: number;
}

interface OfflineAppSchema extends DBSchema {
  packs: {
    key: string;
    value: CompiledCityPack;
  };
  outbox: {
    key: string;
    value: QueuedMutation;
  };
  preferences: {
    key: string;
    value: UserPreferences;
  };
}

const APP_DB_NAME = "wayfare-offline-db";
export const DEFAULT_PREFERENCES: UserPreferences = {
  commuteZoneSlugs: [],
  weeklySurveyCap: 2,
  quietHoursStart: "21:30",
  quietHoursEnd: "06:30",
  isSurveysPaused: false,
  isMotionPulsePaused: false,
  isPushEnabled: false,
};

async function openOfflineDb(): Promise<IDBPDatabase<OfflineAppSchema>> {
  return openDB<OfflineAppSchema>(APP_DB_NAME, 1, {
    upgrade(database) {
      if (!database.objectStoreNames.contains("packs")) {
        database.createObjectStore("packs", { keyPath: "pack_id" });
      }
      if (!database.objectStoreNames.contains("outbox")) {
        database.createObjectStore("outbox", { keyPath: "idempotencyKey" });
      }
      if (!database.objectStoreNames.contains("preferences")) {
        database.createObjectStore("preferences");
      }
    },
  });
}

export async function saveCachedPacks(packs: readonly CompiledCityPack[]): Promise<void> {
  const database = await openOfflineDb();
  const transaction = database.transaction("packs", "readwrite");
  // Observe both request and transaction failures (including quota errors at commit).
  await Promise.all([transaction.done, ...packs.map((pack) => transaction.store.put(pack))]);
}

export async function loadCachedPacks(): Promise<CompiledCityPack[]> {
  const database = await openOfflineDb();
  return database.getAll("packs");
}

export async function enqueueOfflineMutation(mutation: QueuedMutation): Promise<void> {
  const database = await openOfflineDb();
  await database.put("outbox", mutation);
}

export async function listQueuedMutations(): Promise<QueuedMutation[]> {
  const database = await openOfflineDb();
  return database.getAll("outbox");
}

export async function removeQueuedMutation(idempotencyKey: string): Promise<void> {
  const database = await openOfflineDb();
  await database.delete("outbox", idempotencyKey);
}

export async function loadUserPreferences(): Promise<UserPreferences> {
  const database = await openOfflineDb();
  const stored = await database.get("preferences", "current");
  return stored ? { ...DEFAULT_PREFERENCES, ...stored } : DEFAULT_PREFERENCES;
}

export async function saveUserPreferences(prefs: UserPreferences): Promise<void> {
  const database = await openOfflineDb();
  await database.put("preferences", prefs, "current");
}
