# Phase 2 Native Android Bubble Bridge Specification

## Purpose

In v1, Wayfare runs as a pure offline-first Progressive Web App. Mobile browsers forbid rendering floating overlays over other apps and pause `DeviceMotionEvent` / `Geolocation` when the browser is minimized or the screen locks.

To keep v1 zero-friction while making a Phase 2 native Android upgrade drop-in, all sensor, wake-lock, push, and overlay interactions are isolated behind `DeviceBridge` (`frontend/src/bridge/device_bridge.ts`).

## `DeviceBridge` Interface Contract

```typescript
export interface MotionSignal {
  readonly isTransitLikely: boolean;
  readonly confidence: number;
  readonly estimatedSpeedMps: number | null;
  readonly source: "accelerometer" | "geolocation" | "native_activity";
}

export interface DeviceBridge {
  readonly supportsSystemOverlay: boolean;
  startMotionWatch(onSignal: (signal: MotionSignal) => void): () => void;
  acquireWakeLock(): Promise<() => Promise<void>>;
  requestCurrentLocation(): Promise<{
    latitude: number;
    longitude: number;
    accuracyMeters: number;
  }>;
  subscribeWebPush(vapidPublicKey: string): Promise<PushSubscriptionJSON | null>;
}
```

## Phase 2 Capacitor Android Plugin Plan

1. **System Overlay (`SYSTEM_ALERT_WINDOW`)**:
   - Implement a foreground Android `Service` (`WayfareBubbleService`) using `WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY`.
   - Render the identical muted-idle / pulsing-motion orb natively over third-party apps.
   - Tapping the native bubble launches a lightweight Capacitor modal activity or deep-links directly into `/log-transit` inside the PWA WebView, preserving the existing IndexedDB ECDSA device identity.
2. **Low-Battery Hardware Activity Recognition**:
   - Subscribe to Google Play Services `ActivityRecognitionClient.requestActivityUpdates()` filtering `DetectedActivity.IN_VEHICLE`.
   - Emit `MotionSignal { isTransitLikely: true, confidence, estimatedSpeedMps: null, source: "native_activity" }` across the Capacitor bridge when confidence >= 70.
   - Wake `WayfareBubbleService` from muted edge state into gentle pulsation without continuous GPS polling.
3. **Background Ride Recording**:
   - On user confirmation ("I'm on transit"), start a foreground location `Notification` service capturing `FusedLocationProviderClient` points and streaming them to the same `POST /api/v1/trips` signed endpoint (privacy-trimmed server-side before storage).
