import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import {
  WebDeviceBridge,
  evaluateTransitMotion,
  decodeBase64UrlToBytes,
} from "../src/bridge/web_device_bridge";
import {
  buildSignedRequestHeaders,
  getOrCreateAnonymousIdentity,
  saveRegisteredDeviceId,
  sha256Hex,
} from "../src/storage/anonymous_identity";
import { enqueueOfflineMutation, listQueuedMutations } from "../src/storage/offline_store";
import { flushOfflineOutbox } from "../src/api/client";

describe("evaluateTransitMotion", () => {
  it("should detect transit when speed exceeds 3 m/s for at least 8 seconds", () => {
    const briefBurst = evaluateTransitMotion({
      rmsAccelVariance: 0.4,
      speedMps: 6.5,
      sustainedSeconds: 3,
    });
    expect(briefBurst.isTransitLikely).toBe(false);

    const sustainedRide = evaluateTransitMotion({
      rmsAccelVariance: 0.4,
      speedMps: 7.2,
      sustainedSeconds: 10,
    });
    expect(sustainedRide.isTransitLikely).toBe(true);
    expect(sustainedRide.source).toBe("geolocation");
  });

  it("should detect transit from sustained road vibration when GPS speed is unavailable", () => {
    const stationary = evaluateTransitMotion({
      rmsAccelVariance: 0.2,
      speedMps: null,
      sustainedSeconds: 12,
    });
    expect(stationary.isTransitLikely).toBe(false);

    const bumpyBus = evaluateTransitMotion({
      rmsAccelVariance: 1.9,
      speedMps: null,
      sustainedSeconds: 9,
    });
    expect(bumpyBus.isTransitLikely).toBe(true);
    expect(bumpyBus.source).toBe("accelerometer");
  });
});

describe("anonymous ECDSA identity and offline outbox", () => {
  it("should generate a persistent ECDSA P-256 identity and produce verifiable P1363 signatures", async () => {
    const initial = await getOrCreateAnonymousIdentity();
    expect(initial.publicKeyPem).toContain("-----BEGIN PUBLIC KEY-----");
    const registered = await saveRegisteredDeviceId("11111111-2222-3333-4444-555555555555");
    const bodyText = JSON.stringify({ fare_amount: 350 });
    const headers = await buildSignedRequestHeaders(
      registered,
      "POST",
      "/api/v1/trips",
      bodyText,
      "idem-test-1",
    );

    const sigBytes = decodeBase64UrlToBytes(headers["X-Signature"] ?? "");
    expect(sigBytes.byteLength).toBe(64);
    const bodyHash = await sha256Hex(bodyText);
    const canonical = `POST\n/api/v1/trips\n${headers["X-Timestamp"]}\n${bodyHash}\nidem-test-1`;
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      registered.keyPair.publicKey,
      sigBytes.buffer as ArrayBuffer,
      new TextEncoder().encode(canonical),
    );
    expect(verified).toBe(true);
  });

  it("should flush queued offline submissions with preserved idempotency keys on reconnect", async () => {
    await saveRegisteredDeviceId("11111111-2222-3333-4444-555555555555");
    await enqueueOfflineMutation({
      idempotencyKey: "offline-trip-99",
      method: "POST",
      path: "/api/v1/trips",
      bodyJson: JSON.stringify({ origin_label: "Isi Gate", destination_label: "Umudike", fare_amount: 300 }),
      queuedAtIso: new Date().toISOString(),
      label: "Isi Gate -> Umudike",
    });

    const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 201 }));
    vi.stubGlobal("fetch", mockFetch);

    const flushed = await flushOfflineOutbox();
    expect(flushed).toBe(1);
    expect(await listQueuedMutations()).toHaveLength(0);
    const sentHeaders = mockFetch.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(sentHeaders["Idempotency-Key"]).toBe("offline-trip-99");
    vi.unstubAllGlobals();
  });
});

describe("CoreLocation kCLErrorLocationUnknown resilience", () => {
  it("should not call geolocation.watchPosition during passive startMotionWatch", () => {
    const watchPosition = vi.fn();
    Object.defineProperty(globalThis.navigator, "geolocation", {
      configurable: true,
      value: {
        watchPosition,
        clearWatch: vi.fn(),
        getCurrentPosition: vi.fn(),
      },
    });
    const bridge = new WebDeviceBridge();
    const stop = bridge.startMotionWatch(() => undefined);
    expect(watchPosition).not.toHaveBeenCalled();
    stop();
  });

  it("should downgrade watchPosition from high-accuracy GPS to Wi-Fi/cell when CoreLocation emits POSITION_UNAVAILABLE", () => {
    const clearWatch = vi.fn();
    const calls: PositionOptions[] = [];
    const watchPosition = vi.fn(
      (
        onSuccess: PositionCallback,
        onError?: PositionErrorCallback | null,
        options?: PositionOptions,
      ): number => {
        calls.push(options ?? {});
        if (options?.enableHighAccuracy) {
          onError?.({
            code: 2,
            message: "CoreLocationProvider: CoreLocation framework reported a kCLErrorLocationUnknown failure",
            PERMISSION_DENIED: 1,
            POSITION_UNAVAILABLE: 2,
            TIMEOUT: 3,
          });
          return 101;
        }
        onSuccess({
          coords: {
            latitude: 4.8672,
            longitude: 6.9985,
            accuracy: 48,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
            toJSON: () => ({}),
          },
          timestamp: 1_700_000_000_000,
          toJSON: () => ({}),
        });
        return 102;
      },
    );
    Object.defineProperty(globalThis.navigator, "geolocation", {
      configurable: true,
      value: {
        watchPosition,
        clearWatch,
        getCurrentPosition: vi.fn(),
      },
    });

    const bridge = new WebDeviceBridge();
    const fixes: number[] = [];
    const failures: string[] = [];
    const stop = bridge.startLocationStream(
      (fix) => fixes.push(fix.latitude),
      (msg) => failures.push(msg),
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.enableHighAccuracy).toBe(true);
    expect(calls[1]?.enableHighAccuracy).toBe(false);
    expect(clearWatch).toHaveBeenCalledWith(101);
    expect(fixes).toEqual([4.8672]);
    expect(failures).toHaveLength(0);
    stop();
  });

  it("should resolve requestCurrentLocation with low-accuracy triangulation first and retry on transient failure", async () => {
    const attempts: boolean[] = [];
    const getCurrentPosition = vi.fn(
      (
        onSuccess: PositionCallback,
        onError?: PositionErrorCallback | null,
        options?: PositionOptions,
      ): void => {
        attempts.push(Boolean(options?.enableHighAccuracy));
        if (!options?.enableHighAccuracy) {
          onError?.({
            code: 2,
            message: "kCLErrorLocationUnknown",
            PERMISSION_DENIED: 1,
            POSITION_UNAVAILABLE: 2,
            TIMEOUT: 3,
          });
          return;
        }
        onSuccess({
          coords: {
            latitude: 5.5249,
            longitude: 7.4946,
            accuracy: 25,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
            toJSON: () => ({}),
          },
          timestamp: 1_700_000_000_000,
          toJSON: () => ({}),
        });
      },
    );
    Object.defineProperty(globalThis.navigator, "geolocation", {
      configurable: true,
      value: {
        watchPosition: vi.fn(),
        clearWatch: vi.fn(),
        getCurrentPosition,
      },
    });

    const bridge = new WebDeviceBridge();
    const fix = await bridge.requestCurrentLocation();
    expect(attempts).toEqual([false, true]);
    expect(fix.latitude).toBeCloseTo(5.5249, 4);
  });
});
