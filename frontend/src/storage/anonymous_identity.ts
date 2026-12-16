import { openDB, type DBSchema, type IDBPDatabase } from "idb";

interface IdentitySchema extends DBSchema {
  identity: {
    key: string;
    value: {
      readonly keyPair: CryptoKeyPair;
      readonly publicKeyPem: string;
      readonly deviceId: string | null;
      readonly createdAtIso: string;
    };
  };
}

export interface AnonymousDeviceIdentity {
  readonly keyPair: CryptoKeyPair;
  readonly publicKeyPem: string;
  readonly deviceId: string | null;
  readonly createdAtIso: string;
}

const IDENTITY_DB_NAME = "wayfare-identity-db";
const IDENTITY_STORE = "identity";
const PRIMARY_KEY = "primary";

async function openIdentityDb(): Promise<IDBPDatabase<IdentitySchema>> {
  return openDB<IdentitySchema>(IDENTITY_DB_NAME, 1, {
    upgrade(database) {
      if (!database.objectStoreNames.contains(IDENTITY_STORE)) {
        database.createObjectStore(IDENTITY_STORE);
      }
    },
  });
}

/**
 * Load or generate a non-extractable ECDSA P-256 device keypair in IndexedDB.
 */
export async function getOrCreateAnonymousIdentity(): Promise<AnonymousDeviceIdentity> {
  const database = await openIdentityDb();
  const stored = await database.get(IDENTITY_STORE, PRIMARY_KEY);
  if (stored) {
    return stored;
  }
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const spkiBuffer = await crypto.subtle.exportKey("spki", keyPair.publicKey);
  const publicKeyPem = formatSpkiAsPem(new Uint8Array(spkiBuffer));
  const created: AnonymousDeviceIdentity = {
    keyPair,
    publicKeyPem,
    deviceId: null,
    createdAtIso: new Date().toISOString(),
  };
  await database.put(IDENTITY_STORE, created, PRIMARY_KEY);
  return created;
}

export async function saveRegisteredDeviceId(deviceId: string): Promise<AnonymousDeviceIdentity> {
  const database = await openIdentityDb();
  const current = await getOrCreateAnonymousIdentity();
  const updated: AnonymousDeviceIdentity = { ...current, deviceId };
  await database.put(IDENTITY_STORE, updated, PRIMARY_KEY);
  return updated;
}

export async function clearRegisteredDeviceId(): Promise<AnonymousDeviceIdentity> {
  const database = await openIdentityDb();
  const current = await getOrCreateAnonymousIdentity();
  const cleared: AnonymousDeviceIdentity = { ...current, deviceId: null };
  await database.put(IDENTITY_STORE, cleared, PRIMARY_KEY);
  return cleared;
}

/**
 * Sign an HTTP request matching backend `wayfare.transport.security` canonical payload.
 */
export async function buildSignedRequestHeaders(
  identity: AnonymousDeviceIdentity,
  method: string,
  path: string,
  bodyText: string,
  idempotencyKey?: string,
): Promise<Record<string, string>> {
  if (!identity.deviceId) {
    throw new Error("Cannot sign request before anonymous device registration completes");
  }
  const timestampSeconds = String(Math.floor(Date.now() / 1000));
  const idemKey = idempotencyKey ?? crypto.randomUUID();
  const bodyDigestHex = await sha256Hex(bodyText);
  const canonical = `${method.toUpperCase()}\n${path}\n${timestampSeconds}\n${bodyDigestHex}\n${idemKey}`;
  const signatureBuffer = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    identity.keyPair.privateKey,
    new TextEncoder().encode(canonical),
  );
  const signatureBase64Url = encodeBytesToBase64Url(new Uint8Array(signatureBuffer));
  return {
    "Content-Type": "application/json",
    "X-Device-Id": identity.deviceId,
    "X-Timestamp": timestampSeconds,
    "X-Signature": signatureBase64Url,
    "Idempotency-Key": idemKey,
  };
}

export async function sha256Hex(rawText: string): Promise<string> {
  const digestBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawText));
  return Array.from(new Uint8Array(digestBuffer))
    .map((byteValue) => byteValue.toString(16).padStart(2, "0"))
    .join("");
}

export function encodeBytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let byteIndex = 0; byteIndex < bytes.length; byteIndex += 1) {
    binary += String.fromCharCode(bytes[byteIndex] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function formatSpkiAsPem(derBytes: Uint8Array): string {
  let binary = "";
  for (let byteIndex = 0; byteIndex < derBytes.length; byteIndex += 1) {
    binary += String.fromCharCode(derBytes[byteIndex] ?? 0);
  }
  const base64Body = btoa(binary);
  const wrapped = base64Body.match(/.{1,64}/g)?.join("\n") ?? base64Body;
  return `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----`;
}
