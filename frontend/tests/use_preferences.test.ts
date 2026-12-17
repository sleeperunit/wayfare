import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebDeviceBridge } from "../src/bridge/web_device_bridge";
import type { UserPreferences } from "../src/types";
import { usePreferences } from "../src/usePreferences";

const { defaults, fetchKey, save, sync } = vi.hoisted(() => {
  const defaults: UserPreferences = {

    commuteZoneSlugs: ["choba-uniport"],
    weeklySurveyCap: 2,
    quietHoursStart: "21:30",
    quietHoursEnd: "06:30",
    isSurveysPaused: false,
    isMotionPulsePaused: false,
    isPushEnabled: false,
  };
  return {
    defaults,
    fetchKey: vi.fn<() => Promise<string>>(),
    save: vi.fn<(preferences: UserPreferences) => Promise<void>>(),
    sync: vi.fn<(
      preferences: UserPreferences,
      cells?: readonly string[],
      subscription?: PushSubscriptionJSON | null,
    ) => Promise<boolean>>(),
  };
});
vi.mock("../src/api/client", () => ({ fetchVapidPublicKey: fetchKey, syncDevicePresence: sync }));
vi.mock("../src/storage/offline_store", () => ({
  DEFAULT_PREFERENCES: defaults, saveUserPreferences: save,
}));

const subscription: PushSubscriptionJSON = {
  endpoint: document.baseURI,
  keys: { auth: crypto.randomUUID(), p256dh: crypto.randomUUID() },
};
const optedIn = { ...defaults, isPushEnabled: true };

beforeEach(() => {
  vi.useFakeTimers();
  fetchKey.mockResolvedValue(crypto.randomUUID());
  save.mockResolvedValue(undefined);
  sync.mockImplementation(async (_prefs, _cells, change) => Boolean(change));
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("preference persistence and sync", () => {
  it("waits for stable initialization and saves motion-only changes without network or GPS", async () => {
    const { hook, initialize, update, reconnect, location, readPush } = mount();
    const bootstrap = hook.current.initializePreferences;
    await reconnect();
    expect(hook.current.initializePreferences).toBe(bootstrap);
    expect(hook.current.preferences).toEqual(defaults);
    expect(readPush).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    await initialize();
    expect(sync).toHaveBeenCalledTimes(1);
    sync.mockClear();
    await update({ isMotionPulsePaused: true, commuteZoneSlugs: [...defaults.commuteZoneSlugs] });
    await initialize();
    await act(() => vi.runAllTimersAsync());
    expect(hook.current.preferences.isMotionPulsePaused).toBe(true);
    expect(save).toHaveBeenLastCalledWith(hook.current.preferences);
    expect(sync).not.toHaveBeenCalled();
    expect(location).not.toHaveBeenCalled();
  });

  it("updates the slider immediately, debounces presence and cancels scheduled work on unmount", async () => {
    const { hook, initialize, update, unmount, location } = mount();
    await initialize();
    sync.mockClear();
    await update({ weeklySurveyCap: 4 });
    await update({ weeklySurveyCap: 0 });
    expect(hook.current.preferences.weeklySurveyCap).toBe(0);
    expect(save).toHaveBeenLastCalledWith(hook.current.preferences);
    expect(sync).not.toHaveBeenCalled();
    await act(() => vi.runAllTimersAsync());
    expect(sync).toHaveBeenCalledExactlyOnceWith(hook.current.preferences, undefined, undefined);
    await update({ weeklySurveyCap: 3 });
    unmount();
    await vi.runAllTimersAsync();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(location).not.toHaveBeenCalled();
  });

  it("keeps writes in order and replaces queued settings with the latest snapshot", async () => {
    const { hook, initialize, update } = mount();
    await initialize();
    const pending = deferred<boolean>();
    sync.mockClear().mockReturnValueOnce(pending.promise);
    await update({ isSurveysPaused: true });
    await update({ quietHoursStart: "20:30" });
    await update({ commuteZoneSlugs: [], weeklySurveyCap: 5 });
    await act(() => vi.runAllTimersAsync());
    expect(sync).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(false));
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith(hook.current.preferences, undefined, undefined);
  });

  it("keeps the latest local edit behind a slow save without replaying intermediate values", async () => {
    const { initialize, hook } = mount(false);
    await initialize();
    const pending = deferred<void>();
    save.mockReturnValueOnce(pending.promise);
    await act(async () => {
      void hook.current.handleUpdatePreferences({ ...defaults, weeklySurveyCap: 1 });
    });
    await act(async () => {
      void hook.current.handleUpdatePreferences({ ...defaults, weeklySurveyCap: 3 });
      void hook.current.handleUpdatePreferences({ ...defaults, weeklySurveyCap: 4 });
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(hook.current.preferences.weeklySurveyCap).toBe(4);
    await act(async () => pending.resolve(undefined));
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(hook.current.preferences);
    expect(sync).not.toHaveBeenCalled();
  });

  it("reports local and network failures separately and retries only current settings on reconnect", async () => {
    const { hook, initialize, update, setOnline, toast } = mount();
    await initialize();
    save.mockRejectedValueOnce(new Error("Storage unavailable"));
    sync.mockClear().mockRejectedValueOnce(new Error("Timeout"));
    await update({ quietHoursEnd: "08:30" });
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/save settings/i));
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/haven't synced/i));
    await update({ weeklySurveyCap: 7 });
    await setOnline(false);
    await update({ isSurveysPaused: true });
    await act(() => vi.runAllTimersAsync());
    expect(sync).toHaveBeenCalledTimes(1);
    await setOnline(true);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.lastCall?.[0]).toEqual(hook.current.preferences);
  });
});

describe("notification reconciliation", () => {
  it("masks a stored opt-in until both the browser and the server confirm it", async () => {
    const { hook, initialize, readPush, permission, subscribe } = mount();
    readPush.mockResolvedValue(subscription);
    const pending = deferred<boolean>();
    sync.mockReturnValueOnce(pending.promise);
    await initialize(optedIn);
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    expect(sync).toHaveBeenCalledExactlyOnceWith(optedIn, undefined, subscription);
    await act(async () => pending.resolve(true));
    expect(hook.current.preferences.isPushEnabled).toBe(true);
    expect(permission).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("checks offline and again on reconnect, clearing a revoked subscription without prompting", async () => {
    const { hook, initialize, readPush, setOnline, reconnect, permission } = mount(false);
    readPush.mockResolvedValue(subscription);
    await initialize(optedIn);
    expect(readPush).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    await setOnline(true);
    expect(hook.current.preferences.isPushEnabled).toBe(true);
    readPush.mockResolvedValue(null);
    await reconnect();
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    expect(save).toHaveBeenLastCalledWith(defaults);
    expect(sync).toHaveBeenLastCalledWith(defaults, undefined, null);
    expect(permission).not.toHaveBeenCalled();
  });

  it("does not confuse a lookup failure with revocation or a server flag with local permission", async () => {
    const { hook, initialize, readPush, unsubscribe, toast } = mount();
    readPush.mockRejectedValueOnce(new Error("Registration unavailable"));
    sync.mockResolvedValue(true);
    await initialize(optedIn);
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    expect(sync).toHaveBeenCalledExactlyOnceWith(optedIn, undefined, undefined);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/check this browser/i));
  });

  it("discards a browser lookup that failed after reconnect instead of writing an old snapshot", async () => {
    const { hook, initialize, reconnect, readPush, toast } = mount();
    const pending = deferred<PushSubscriptionJSON | null>();
    readPush.mockReturnValueOnce(pending.promise).mockResolvedValue(subscription);
    await initialize(optedIn);
    await reconnect();
    await act(async () => pending.reject(new Error("Old lookup failed")));
    expect(sync).toHaveBeenCalledExactlyOnceWith(optedIn, undefined, subscription);
    expect(hook.current.preferences.isPushEnabled).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });

  it("ignores an obsolete registration response after reconnect and uses the new browser state", async () => {
    const { hook, initialize, reconnect, readPush, update } = mount();
    const pending = deferred<boolean>();
    readPush.mockResolvedValueOnce(subscription);
    sync.mockReturnValueOnce(pending.promise);
    await initialize(optedIn);
    await reconnect();
    await update({ isMotionPulsePaused: true });
    await act(async () => pending.resolve(true));
    expect(hook.current.preferences).toEqual({ ...defaults, isMotionPulsePaused: true });
    expect(sync).toHaveBeenLastCalledWith(hook.current.preferences, undefined, null);
    expect(hook.current.isPushBusy).toBe(false);
  });
});

describe("notification controls", () => {
  it("serializes registration behind settings, guards double clicks and preserves edits during enable", async () => {
    const { hook, initialize, update, subscribe, location } = mount();
    await initialize();
    const settings = deferred<boolean>();
    const registration = deferred<boolean>();
    sync.mockClear().mockReturnValueOnce(settings.promise).mockReturnValueOnce(registration.promise);
    await update({ isSurveysPaused: true });
    await act(async () => {
      void hook.current.handleTogglePush();
      void hook.current.handleTogglePush();
    });
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledWith(await fetchKey.mock.results[0]?.value);
    expect(hook.current.isPushBusy).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    await update({ quietHoursEnd: "07:30" });
    await act(async () => settings.resolve(false));
    expect(sync).toHaveBeenLastCalledWith(hook.current.preferences, undefined, subscription);
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    await update({ isMotionPulsePaused: true });
    await act(async () => registration.resolve(true));
    expect(sync).toHaveBeenCalledTimes(2);
    expect(hook.current.preferences).toEqual({
      ...optedIn, isSurveysPaused: true, quietHoursEnd: "07:30", isMotionPulsePaused: true,
    });
    expect(save).toHaveBeenLastCalledWith(hook.current.preferences);
    expect(hook.current.isPushBusy).toBe(false);
    expect(location).not.toHaveBeenCalled();
  });

  it("does not prompt offline or blame browser permissions when the key fetch fails", async () => {
    const { initialize, toggle, permission, toast, subscribe, setOnline } = mount(false);
    await initialize();
    await toggle();
    expect(permission).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/connect to the internet/i));
    await setOnline(true);
    fetchKey.mockRejectedValueOnce(new Error("Server unavailable"));
    await toggle();
    expect(subscribe).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/server/i));
  });

  it("does not enable push on denial, missing browser keys, server refusal or timeout", async () => {
    const { hook, initialize, toggle, permission, subscribe, toast } = mount();
    await initialize();
    sync.mockClear();
    permission.mockResolvedValueOnce("denied");
    await toggle();
    expect(fetchKey).not.toHaveBeenCalled();
    subscribe.mockResolvedValueOnce({ endpoint: subscription.endpoint });
    await toggle();
    expect(sync).not.toHaveBeenCalled();
    sync.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("Timeout"));
    await toggle();
    await toggle();
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    expect(hook.current.isPushBusy).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/turned on/i));
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/retry on reconnect/i));
  });

  it("retries an unconfirmed subscription with fresh settings and no new prompt", async () => {
    const { hook, initialize, toggle, update, readPush, permission, setOnline } = mount();
    await initialize();
    sync.mockRejectedValueOnce(new Error("Offline"));
    await toggle();
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    await setOnline(false);
    await update({ commuteZoneSlugs: [] });
    readPush.mockResolvedValue(subscription);
    await setOnline(true);
    expect(sync).toHaveBeenLastCalledWith({ ...defaults, commuteZoneSlugs: [] }, undefined, subscription);
    expect(hook.current.preferences).toEqual({ ...optedIn, commuteZoneSlugs: [] });
    expect(permission).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes and clears on the server without a permission prompt", async () => {
    const { hook, initialize, toggle, readPush, unsubscribe, permission, toast } = mount();
    readPush.mockResolvedValue(subscription);
    await initialize(optedIn);
    await toggle();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenLastCalledWith(defaults, undefined, null);
    expect(save).toHaveBeenLastCalledWith(defaults);
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    expect(permission).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/turned off/i));
  });

  it("unsubscribes offline and retries a failed server clear without re-enabling", async () => {
    const { hook, initialize, toggle, readPush, unsubscribe, setOnline, toast, reconnect } = mount();
    readPush.mockResolvedValueOnce(subscription);
    await initialize(optedIn);
    sync.mockClear();
    await setOnline(false);
    await toggle();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    readPush.mockRejectedValueOnce(new Error("Registration unavailable"));
    sync.mockResolvedValueOnce(true);
    await setOnline(true);
    expect(sync).toHaveBeenCalledExactlyOnceWith(defaults, undefined, null);
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/server still has/i));
    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/turned off/i));
    await reconnect();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith(defaults, undefined, null);
  });

  it("never revives a leftover browser subscription after an opt-out and reload", async () => {
    const { hook, initialize, readPush, unsubscribe, permission } = mount();
    readPush.mockResolvedValue(subscription);
    await initialize();
    expect(hook.current.preferences.isPushEnabled).toBe(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledExactlyOnceWith(defaults, undefined, null);
    expect(permission).not.toHaveBeenCalled();
  });

  it("attempts the server clear even when the browser refuses to unsubscribe", async () => {
    const { initialize, toggle, readPush, unsubscribe, toast } = mount();
    readPush.mockResolvedValueOnce(subscription);
    await initialize(optedIn);
    unsubscribe.mockResolvedValueOnce(false);
    await toggle();
    expect(sync.mock.lastCall?.[2]).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/couldn't unsubscribe/i));
    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/turned off/i));
  });
});

function mount(isOnline = true) {
  const bridge = new WebDeviceBridge();
  const location = vi.spyOn(bridge, "requestCurrentLocation");
  const readPush = vi.spyOn(bridge, "getWebPushSubscription").mockResolvedValue(null);
  const permission = vi.spyOn(bridge, "requestWebPushPermission").mockResolvedValue("granted");
  const subscribe = vi.spyOn(bridge, "subscribeWebPush").mockResolvedValue(subscription);
  const unsubscribe = vi.spyOn(bridge, "unsubscribeWebPush").mockResolvedValue(true);
  const toast = vi.fn<(message: string) => void>();
  const { result: hook, rerender, unmount } = renderHook(
    (online: boolean) => usePreferences(bridge, online, toast),
    { initialProps: isOnline, reactStrictMode: true },
  );
  const setOnline = (online: boolean) => act(async () => rerender(online));
  return {
    hook, unmount, toast, location, readPush, permission, subscribe, unsubscribe, setOnline,
    initialize: (stored = defaults) => act(async () => hook.current.initializePreferences(stored)),
    update: (changes: Partial<UserPreferences>) => act(async () => {
      await hook.current.handleUpdatePreferences({ ...hook.current.preferences, ...changes });
    }),
    toggle: () => act(async () => hook.current.handleTogglePush()),
    reconnect: async () => {
      await setOnline(false);
      await setOnline(true);
    },
  };
}

function deferred<Resolution>() {
  let resolve!: (resolution: Resolution) => void;
  let reject!: (failure: Error) => void;
  const promise = new Promise<Resolution>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}
