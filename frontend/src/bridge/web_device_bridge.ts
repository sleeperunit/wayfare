import type { DeviceBridge, GeoFix, MotionSignal } from "./device_bridge";

export interface MotionEvaluatorSample {
  readonly rmsAccelVariance: number;
  readonly speedMps: number | null;
  readonly sustainedSeconds: number;
}

const TRANSIT_SPEED_THRESHOLD_MPS = 3.0;
const TRANSIT_ACCEL_VARIANCE_THRESHOLD = 1.45;
const SUSTAINED_WINDOW_SECONDS = 8.0;
const RECENT_FIX_TTL_MS = 120_000;
const PERMISSION_DENIED_CODE = 1;

/**
 * Pure threshold classifier fusing foreground accelerometer vibration and GPS velocity.
 */
export function evaluateTransitMotion(sample: MotionEvaluatorSample): MotionSignal {
  if (sample.speedMps !== null && sample.speedMps >= TRANSIT_SPEED_THRESHOLD_MPS) {
    const sustainedFactor = Math.min(1, sample.sustainedSeconds / SUSTAINED_WINDOW_SECONDS);
    const isTransitLikely = sample.sustainedSeconds >= SUSTAINED_WINDOW_SECONDS;
    return {
      isTransitLikely,
      confidence: Number((0.45 + 0.55 * sustainedFactor).toFixed(2)),
      estimatedSpeedMps: Number(sample.speedMps.toFixed(2)),
      source: "geolocation",
    };
  }
  const hasVehicleVibration = sample.rmsAccelVariance >= TRANSIT_ACCEL_VARIANCE_THRESHOLD;
  const isTransitLikely =
    hasVehicleVibration && sample.sustainedSeconds >= SUSTAINED_WINDOW_SECONDS;
  return {
    isTransitLikely,
    confidence: hasVehicleVibration ? 0.68 : 0.15,
    estimatedSpeedMps: sample.speedMps,
    source: "accelerometer",
  };
}

export function formatGeolocationError(geoError: Pick<GeolocationPositionError, "code" | "message">): string {
  if (geoError.code === PERMISSION_DENIED_CODE) {
    return "Location access is turned off for this browser.";
  }
  return "Could not pinpoint your location indoors yet — try stepping near a window or pick a stop.";
}

function positionToGeoFix(position: GeolocationPosition): GeoFix {
  return {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    accuracyMeters: position.coords.accuracy,
    speedMps: position.coords.speed,
    timestampMs: position.timestamp,
  };
}

export class WebDeviceBridge implements DeviceBridge {
  readonly supportsSystemOverlay = false;
  private lastKnownFix: GeoFix | null = null;
  private lastKnownFixSavedAtMs = 0;

  private cacheFix(fix: GeoFix): GeoFix {
    this.lastKnownFix = fix;
    this.lastKnownFixSavedAtMs = Date.now();
    return fix;
  }

  private getRecentCachedFix(): GeoFix | null {
    if (!this.lastKnownFix) {
      return null;
    }
    if (Date.now() - this.lastKnownFixSavedAtMs > RECENT_FIX_TTL_MS) {
      return null;
    }
    return this.lastKnownFix;
  }

  async requestMotionPermission(): Promise<void> {
    if (typeof DeviceMotionEvent === "undefined") {
      return;
    }
    const motionCtor = DeviceMotionEvent as unknown as {
      requestPermission?: () => Promise<"granted" | "denied">;
    };
    if (typeof motionCtor.requestPermission === "function") {
      try {
        await motionCtor.requestPermission();
      } catch {
        // Ignore user dismissal or non-gesture invocations
      }
    }
  }

  startMotionWatch(onSignal: (signal: MotionSignal) => void): () => void {
    const magnitudes: number[] = [];
    let activeMotionSinceMs: number | null = null;

    const handleDeviceMotion = (motionEvent: DeviceMotionEvent): void => {
      const accel = motionEvent.accelerationIncludingGravity;
      if (!accel || accel.x === null || accel.y === null || accel.z === null) {
        return;
      }
      const magnitude = Math.hypot(accel.x, accel.y, accel.z);
      magnitudes.push(magnitude);
      if (magnitudes.length > 24) {
        magnitudes.shift();
      }
      const variance = computeVariance(magnitudes);
      const recentSpeed = this.getRecentCachedFix()?.speedMps ?? null;
      const isActive =
        variance >= TRANSIT_ACCEL_VARIANCE_THRESHOLD ||
        (recentSpeed !== null && recentSpeed >= TRANSIT_SPEED_THRESHOLD_MPS);
      const nowMs = Date.now();
      activeMotionSinceMs = isActive ? (activeMotionSinceMs ?? nowMs) : null;
      const sustainedSeconds =
        activeMotionSinceMs === null ? 0 : (nowMs - activeMotionSinceMs) / 1000;
      onSignal(
        evaluateTransitMotion({
          rmsAccelVariance: variance,
          speedMps: recentSpeed,
          sustainedSeconds,
        }),
      );
    };

    const handleSyntheticTrigger = (customEvent: Event): void => {
      const detail = (customEvent as CustomEvent<MotionSignal | undefined>).detail;
      onSignal(
        detail ?? {
          isTransitLikely: true,
          confidence: 0.92,
          estimatedSpeedMps: 8.4,
          source: "geolocation",
        },
      );
    };

    // Passive accelerometer watch only — never invoke geolocation.watchPosition on page load,
    // avoiding unsolicited permission prompts and iOS/macOS CoreLocation kCLErrorLocationUnknown spam.
    window.addEventListener("devicemotion", handleDeviceMotion);
    window.addEventListener("wayfare:simulate-motion", handleSyntheticTrigger);

    return () => {
      window.removeEventListener("devicemotion", handleDeviceMotion);
      window.removeEventListener("wayfare:simulate-motion", handleSyntheticTrigger);
    };
  }

  startLocationStream(
    onFix: (fix: GeoFix) => void,
    onFailure?: (message: string) => void,
  ): () => void {
    if (!("geolocation" in navigator)) {
      onFailure?.("Location is unavailable in this browser.");
      return () => undefined;
    }

    let isStopped = false;
    let activeWatchId: number | null = null;
    let watchGeneration = 0;
    let didDowngradeAccuracy = false;
    let receivedAnyFix = false;

    const clearCurrentWatch = (): void => {
      if (activeWatchId !== null) {
        navigator.geolocation.clearWatch(activeWatchId);
        activeWatchId = null;
      }
    };

    const attachWatch = (highAccuracy: boolean): void => {
      if (isStopped) {
        return;
      }
      const generation = ++watchGeneration;
      clearCurrentWatch();
      const watchId = navigator.geolocation.watchPosition(
        (position) => {
          if (isStopped) {
            return;
          }
          receivedAnyFix = true;
          onFix(this.cacheFix(positionToGeoFix(position)));
        },
        (geoError) => {
          if (isStopped) {
            return;
          }
          if (geoError.code === PERMISSION_DENIED_CODE) {
            clearCurrentWatch();
            onFailure?.(formatGeolocationError(geoError));
            return;
          }
          // CoreLocation reports kCLErrorLocationUnknown (POSITION_UNAVAILABLE, code 2) or TIMEOUT
          // indoors when satellite GPS cannot lock. Seamlessly downgrade to Wi-Fi / cell positioning.
          if (highAccuracy && !didDowngradeAccuracy) {
            didDowngradeAccuracy = true;
            attachWatch(false);
            return;
          }
          if (!receivedAnyFix) {
            onFailure?.(formatGeolocationError(geoError));
          }
        },
        highAccuracy
          ? { enableHighAccuracy: true, maximumAge: 10_000, timeout: 10_000 }
          : { enableHighAccuracy: false, maximumAge: 30_000, timeout: 20_000 },
      );
      if (isStopped || generation !== watchGeneration) {
        navigator.geolocation.clearWatch(watchId);
      } else {
        activeWatchId = watchId;
      }
    };

    attachWatch(true);

    return () => {
      isStopped = true;
      clearCurrentWatch();
    };
  }

  async acquireWakeLock(): Promise<() => Promise<void>> {
    const wakeLockApi = (navigator as Navigator & { wakeLock?: WakeLock }).wakeLock;
    if (!wakeLockApi) {
      return async () => undefined;
    }
    try {
      const sentinel = await wakeLockApi.request("screen");
      return async () => {
        await sentinel.release();
      };
    } catch {
      return async () => undefined;
    }
  }

  async requestCurrentLocation(): Promise<GeoFix> {
    if (!("geolocation" in navigator)) {
      throw new Error("Location is unavailable in this browser.");
    }

    const getFixOnce = (options: PositionOptions): Promise<GeoFix> =>
      new Promise((resolvePromise, rejectPromise) => {
        navigator.geolocation.getCurrentPosition(
          (position) => resolvePromise(this.cacheFix(positionToGeoFix(position))),
          (geoError) => rejectPromise(geoError),
          options,
        );
      });

    try {
      // Use Wi-Fi / cell triangulation first so indoor mobile & macOS CoreLocation requests
      // resolve quickly without triggering satellite cold-start kCLErrorLocationUnknown failures.
      return await getFixOnce({
        enableHighAccuracy: false,
        timeout: 8_000,
        maximumAge: 60_000,
      });
    } catch (firstErr) {
      const geoErr = firstErr as GeolocationPositionError | undefined;
      if (geoErr?.code === PERMISSION_DENIED_CODE) {
        throw new Error(formatGeolocationError(geoErr));
      }
      try {
        return await getFixOnce({
          enableHighAccuracy: true,
          timeout: 10_000,
          maximumAge: 120_000,
        });
      } catch (secondErr) {
        const cached = this.getRecentCachedFix();
        if (cached) {
          return cached;
        }
        const finalErr = (secondErr ?? firstErr) as GeolocationPositionError | undefined;
        throw new Error(
          finalErr && typeof finalErr.code === "number"
            ? formatGeolocationError(finalErr)
            : "Could not pinpoint your location right now.",
        );
      }
    }
  }

  async requestWebPushPermission(): Promise<NotificationPermission | null> {
    if (!supportsWebPush()) return null;
    return Notification.permission === "default"
      ? Notification.requestPermission()
      : Notification.permission;
  }

  async getWebPushSubscription(): Promise<PushSubscriptionJSON | null> {
    if (!supportsWebPush() || Notification.permission !== "granted") return null;
    const manager = await getPushManager();
    const subscription = await manager?.getSubscription();
    return subscription?.toJSON() ?? null;
  }

  async subscribeWebPush(vapidPublicKey: string): Promise<PushSubscriptionJSON | null> {
    if (!supportsWebPush() || Notification.permission !== "granted") return null;
    const manager = await getPushManager();
    if (!manager) return null;
    const existing = await manager.getSubscription();
    if (existing) return existing.toJSON();

    const created = await manager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeBase64UrlToBytes(vapidPublicKey).buffer as ArrayBuffer,
    });
    return created.toJSON();
  }

  async unsubscribeWebPush(): Promise<boolean> {
    const manager = await getPushManager();
    const subscription = await manager?.getSubscription();
    return subscription ? subscription.unsubscribe() : true;
  }
}

export function triggerSimulatedMotion(isTransitLikely: boolean): void {
  const signal: MotionSignal = {
    isTransitLikely,
    confidence: isTransitLikely ? 0.94 : 0.1,
    estimatedSpeedMps: isTransitLikely ? 9.2 : 0.0,
    source: "geolocation",
  };
  window.dispatchEvent(new CustomEvent("wayfare:simulate-motion", { detail: signal }));
}

function supportsWebPush(): boolean {
  return (
    Boolean(navigator.serviceWorker) &&
    typeof PushManager !== "undefined" &&
    typeof Notification !== "undefined" &&
    typeof Notification.requestPermission === "function"
  );
}

async function getPushManager(): Promise<PushManager | undefined> {
  // `ready` never settles if no worker is registered (including the development build).
  const registration = await navigator.serviceWorker?.getRegistration();
  return registration?.pushManager;
}

function computeVariance(samples: readonly number[]): number {
  if (samples.length < 2) {
    return 0;
  }
  const mean = samples.reduce((sum, entry) => sum + entry, 0) / samples.length;
  const squaredDiffs = samples.reduce((sum, entry) => sum + (entry - mean) ** 2, 0);
  return Math.sqrt(squaredDiffs / samples.length);
}

export function decodeBase64UrlToBytes(encoded: string): Uint8Array {
  const padding = "=".repeat((4 - (encoded.length % 4)) % 4);
  const normalized = (encoded + padding).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let byteIndex = 0; byteIndex < binary.length; byteIndex += 1) {
    bytes[byteIndex] = binary.charCodeAt(byteIndex);
  }
  return bytes;
}
