import { useLayoutEffect, useState } from "react";
import { fetchVapidPublicKey, syncDevicePresence } from "./api/client";
import type { DeviceBridge } from "./bridge/device_bridge";
import { DEFAULT_PREFERENCES, saveUserPreferences } from "./storage/offline_store";
import type { UserPreferences } from "./types";

type PushToast = (message: string) => void;
type PresenceOutcome = boolean | "failed" | "superseded";
const SURVEY_CAP_DEBOUNCE_MS = 350;

export function usePreferences(bridge: DeviceBridge, isOnline: boolean, pushToast: PushToast) {
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_PREFERENCES);
  const [isPushBusy, setPushBusy] = useState(false);
  const [isInitialized, setInitialized] = useState(false);
  const [session] = useState(() => new PreferencesSession(
    bridge, isOnline, pushToast, setPreferences, setPushBusy, setInitialized,
  ));

  useLayoutEffect(() => {
    session.configure(bridge, isOnline, pushToast);
  }, [session, bridge, isOnline, pushToast]);
  useLayoutEffect(() => () => session.dispose(), [session]);

  return {
    preferences,
    handleUpdatePreferences: session.update,
    handleTogglePush: session.togglePush,
    isPushBusy,
    isInitialized,
    initializePreferences: session.initialize,
  };
}

class PreferencesSession {
  private latest: UserPreferences = DEFAULT_PREFERENCES;
  private isInitialized = false;
  private isDisposed = false;
  private isPushBusy = false;
  private wantsPush = false;
  private hasVerifiedPush = false;
  private needsRecheck = false;
  private connection = 0;
  private revision = 0;
  private capTimer?: ReturnType<typeof setTimeout>;
  private saves = Promise.resolve();
  private writes: Promise<PresenceOutcome> = Promise.resolve("superseded");

  constructor(
    private bridge: DeviceBridge,
    private isOnline: boolean,
    private pushToast: PushToast,
    private readonly setPreferences: (preferences: UserPreferences) => void,
    private readonly setPushBusy: (isBusy: boolean) => void,
    private readonly setInitialized: (isInitialized: boolean) => void,
  ) {}

  configure(bridge: DeviceBridge, isOnline: boolean, pushToast: PushToast): void {
    this.isDisposed = false;
    this.bridge = bridge;
    this.pushToast = pushToast;
    if (this.isOnline === isOnline) return;
    this.isOnline = isOnline;
    this.connection += 1;
    this.cancelScheduledSync();
    if (isOnline && this.isInitialized) this.recheck();
  }

  dispose(): void {
    this.isDisposed = true;
    this.connection += 1;
    this.cancelScheduledSync();
  }

  readonly initialize = (stored: UserPreferences): void => {
    if (this.isInitialized || this.isDisposed) return;
    this.isInitialized = true;
    this.setInitialized(true);
    this.latest = stored;
    this.wantsPush = stored.isPushEnabled;
    this.publish();
    this.recheck();
  };

  readonly update = async (next: UserPreferences): Promise<void> => {
    if (!this.isInitialized || this.isDisposed) return;
    const previous = this.latest;
    // Only the notification flow may change registration, never a stale form snapshot.
    this.latest = { ...next, isPushEnabled: previous.isPushEnabled };
    this.publish();
    if (this.isOnline && hasPresenceChanges(previous, next)) {
      this.scheduleSync(previous.weeklySurveyCap !== next.weeklySurveyCap);
    }
    await this.persist();
  };

  readonly togglePush = async (): Promise<void> => {
    if (!this.isInitialized || this.isDisposed || this.isPushBusy) return;
    if (this.hasVerifiedPush) {
      await this.runPushAction(() => this.disablePush());
    } else if (this.isOnline) {
      await this.runPushAction(() => this.enablePush());
    } else {
      this.notify("Connect to the internet to turn on notifications.");
    }
  };

  private publish(): void {
    // A persisted opt-in alone doesn't prove the browser and server still agree.
    if (!this.isDisposed) this.setPreferences({ ...this.latest, isPushEnabled: this.hasVerifiedPush });
  }

  private notify(message: string): void {
    if (!this.isDisposed) this.pushToast(message);
  }

  private persist(): Promise<void> {
    const snapshot = this.latest;
    this.saves = this.saves.then(async () => {
      if (snapshot !== this.latest) return;
      try {
        await saveUserPreferences(snapshot);
      } catch {
        this.notify("Couldn't save settings on this device. Changes may be lost after reload.");
      }
    });
    return this.saves;
  }

  private cancelScheduledSync(): void {
    clearTimeout(this.capTimer);
    this.capTimer = undefined;
    this.revision += 1;
  }

  private scheduleSync(shouldDebounce: boolean): void {
    this.cancelScheduledSync();
    if (shouldDebounce) {
      this.capTimer = setTimeout(() => void this.syncSettings(), SURVEY_CAP_DEBOUNCE_MS);
    } else {
      void this.syncSettings();
    }
  }

  private async syncSettings(): Promise<void> {
    const outcome = await this.writePresence();
    if (outcome === "failed") {
      this.notify("Settings haven't synced. We'll retry when you reconnect.");
    } else if (outcome === false && this.hasVerifiedPush) {
      this.recheck();
    }
  }

  private writePresence(subscription?: PushSubscriptionJSON | null): Promise<PresenceOutcome> {
    this.cancelScheduledSync();
    const connection = this.connection;
    const revision = this.revision;
    // A newer settings edit can supersede another edit, but not an explicit subscribe/clear.
    const isCurrent = (): boolean => !this.isDisposed && this.isOnline &&
      connection === this.connection && (subscription !== undefined || revision === this.revision);
    this.writes = this.writes.then(async (): Promise<PresenceOutcome> => {
      if (!isCurrent()) return "superseded";
      // This write also contains edits made while registration was waiting in the queue.
      if (subscription !== undefined) this.cancelScheduledSync();
      try {
        const hasPush = await syncDevicePresence(this.latest, undefined, subscription);
        return isCurrent() ? hasPush : "superseded";
      } catch {
        return isCurrent() ? "failed" : "superseded";
      }
    });
    return this.writes;
  }

  private recheck(): void {
    if (this.isPushBusy) {
      this.needsRecheck = true;
      return;
    }
    void this.runPushAction(() => this.reconcile());
  }

  private async runPushAction(action: () => Promise<void>): Promise<void> {
    this.isPushBusy = true;
    this.setPushBusy(true);
    try {
      await action();
    } catch {
      this.notify("Couldn't update notifications. Check your browser settings and try again.");
    } finally {
      this.isPushBusy = false;
      if (!this.isDisposed) this.setPushBusy(false);
      if (!this.isDisposed && this.needsRecheck) {
        this.needsRecheck = false;
        this.recheck();
      }
    }
  }

  private async reconcile(): Promise<void> {
    const subscription = await this.bridge.getWebPushSubscription().catch(() => undefined);
    if (this.isDisposed || this.needsRecheck) return;
    if (subscription === undefined) {
      await this.handleLookupFailure();
      return;
    }
    if (this.wantsPush && isUsableSubscription(subscription)) {
      if (this.isOnline) await this.registerPush(subscription, false);
      return;
    }
    await this.reconcileOptOut(subscription);
  }

  private async handleLookupFailure(): Promise<void> {
    this.hasVerifiedPush = false;
    this.publish();
    this.notify("Couldn't check this browser's notification subscription.");
    if (!this.isOnline) return;
    // A failed lookup isn't a revocation, but it must not block an existing opt-out.
    if (this.wantsPush) await this.syncSettings();
    else await this.clearRegistration();
  }

  private async reconcileOptOut(subscription: PushSubscriptionJSON | null): Promise<void> {
    if (this.wantsPush) this.notify("Notifications are no longer active in this browser.");
    this.wantsPush = false;
    await this.recordPush(false);
    if (this.isDisposed || this.needsRecheck) return;
    // Reapply opt-outs after offline use or a reload, even if the last clear never arrived.
    if (subscription) await this.unsubscribe();
    if (this.isOnline) await this.clearRegistration();
  }

  private async enablePush(): Promise<void> {
    // Browsers may require a user gesture; request permission before awaiting the VAPID fetch.
    const permission = await this.bridge.requestWebPushPermission();
    if (permission !== "granted") {
      this.notify(permissionMessage(permission));
      return;
    }
    if (!this.canRegister()) return;
    const vapidKey = await fetchVapidPublicKey().catch(() => null);
    if (!this.canRegister()) return;
    if (!vapidKey) {
      this.notify("Couldn't load the notification key from the server. Please try again.");
      return;
    }
    const subscription = await this.bridge.subscribeWebPush(vapidKey);
    if (!isUsableSubscription(subscription)) {
      this.notify("This browser couldn't register for notifications. Reload and try again.");
      return;
    }
    this.wantsPush = true;
    await this.registerPush(subscription, true);
  }

  private canRegister(): boolean {
    if (this.isDisposed) return false;
    if (!this.isOnline) this.notify("Connection lost. Reconnect and try turning on notifications again.");
    return this.isOnline;
  }

  private async registerPush(subscription: PushSubscriptionJSON, isManual: boolean): Promise<void> {
    if (this.needsRecheck) return;
    const outcome = await this.writePresence(subscription);
    if (outcome === "superseded") {
      if (!this.isOnline && isManual) this.notify("We'll retry notification setup on reconnect.");
      return;
    }
    if (outcome === "failed") {
      this.hasVerifiedPush = false;
      this.publish();
      this.notify("Couldn't confirm notifications with the server. We'll retry on reconnect.");
      return;
    }
    await this.recordPush(outcome);
    if (!outcome) {
      this.notify("The server didn't register notifications. We'll retry on reconnect.");
    } else if (isManual) {
      this.notify("Notifications turned on for your travel areas.");
    }
  }

  private async disablePush(): Promise<void> {
    this.wantsPush = false;
    const isUnsubscribed = await this.unsubscribe();
    if (isUnsubscribed) await this.recordPush(false);
    const isCleared = await this.clearRegistration();
    if (isCleared && !isUnsubscribed) await this.recordPush(false);
    if (isCleared && isUnsubscribed) this.notify("Notifications turned off.");
  }

  private async unsubscribe(): Promise<boolean> {
    // Still attempt the server clear if the browser refuses to unsubscribe.
    const isRemoved = await this.bridge.unsubscribeWebPush().catch(() => false);
    if (!isRemoved) this.notify("Couldn't unsubscribe this browser. Check its notification permissions.");
    return isRemoved;
  }

  private async clearRegistration(): Promise<boolean> {
    if (this.needsRecheck || this.isDisposed) return false;
    if (!this.isOnline) {
      this.notify("You're offline. We'll clear notifications on the server when you reconnect.");
      return false;
    }
    const outcome = await this.writePresence(null);
    if (outcome === false) return true;
    if (outcome === true) {
      this.notify("The server still has your notification subscription. We'll retry on reconnect.");
    } else if (!this.needsRecheck) {
      this.notify("Couldn't sync settings or confirm notifications are off. We'll retry on reconnect.");
    }
    return false;
  }

  private async recordPush(isEnabled: boolean): Promise<void> {
    const hasChanged = this.latest.isPushEnabled !== isEnabled;
    if (this.isDisposed || (!hasChanged && this.hasVerifiedPush === isEnabled)) return;
    this.hasVerifiedPush = isEnabled;
    if (hasChanged) this.latest = { ...this.latest, isPushEnabled: isEnabled };
    this.publish();
    if (hasChanged) await this.persist();
  }
}

function hasPresenceChanges(previous: UserPreferences, next: UserPreferences): boolean {
  return previous.weeklySurveyCap !== next.weeklySurveyCap ||
    previous.isSurveysPaused !== next.isSurveysPaused ||
    previous.quietHoursStart !== next.quietHoursStart ||
    previous.quietHoursEnd !== next.quietHoursEnd ||
    previous.commuteZoneSlugs.length !== next.commuteZoneSlugs.length ||
    previous.commuteZoneSlugs.some((slug, index) => slug !== next.commuteZoneSlugs[index]);
}

function isUsableSubscription(subscription: PushSubscriptionJSON | null): subscription is PushSubscriptionJSON {
  if (!subscription?.endpoint || !subscription.keys?.p256dh || !subscription.keys.auth) return false;
  return subscription.expirationTime == null || subscription.expirationTime > Date.now();
}

function permissionMessage(permission: Exclude<NotificationPermission, "granted"> | null): string {
  if (permission === null) return "This browser doesn't support push notifications.";
  if (permission === "denied") return "Notifications are blocked in your browser settings.";
  return "Notification permission wasn't granted.";
}
