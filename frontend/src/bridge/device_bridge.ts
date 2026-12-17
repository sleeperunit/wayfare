/**
 * Hardware and OS integration contract isolating v1 Web PWA APIs from
 * Phase 2 native Android Capacitor overlays (SYSTEM_ALERT_WINDOW + ActivityRecognition).
 */
export interface MotionSignal {
  readonly isTransitLikely: boolean;
  readonly confidence: number;
  readonly estimatedSpeedMps: number | null;
  readonly source: "accelerometer" | "geolocation" | "native_activity";
}

export interface GeoFix {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyMeters: number;
  readonly speedMps: number | null;
  readonly timestampMs: number;
}

export interface DeviceBridge {
  readonly supportsSystemOverlay: boolean;
  startMotionWatch(onSignal: (signal: MotionSignal) => void): () => void;
  requestMotionPermission?(): Promise<void>;
  startLocationStream(
    onFix: (fix: GeoFix) => void,
    onFailure?: (message: string) => void,
  ): () => void;
  acquireWakeLock(): Promise<() => Promise<void>>;
  requestCurrentLocation(): Promise<GeoFix>;
  requestWebPushPermission(): Promise<NotificationPermission | null>;
  getWebPushSubscription(): Promise<PushSubscriptionJSON | null>;
  subscribeWebPush(vapidPublicKey: string): Promise<PushSubscriptionJSON | null>;
  /** Resolves true if no subscription remains, including when already unsubscribed. */
  unsubscribeWebPush(): Promise<boolean>;
}
