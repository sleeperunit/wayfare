import { afterEach, describe, expect, it, vi } from "vitest";
import { WebDeviceBridge } from "../src/bridge/web_device_bridge";

const bridge = new WebDeviceBridge();
const subscription: PushSubscriptionJSON = {
  endpoint: document.baseURI,
  keys: { auth: crypto.randomUUID(), p256dh: crypto.randomUUID() },
};

afterEach(() => vi.unstubAllGlobals());

describe("WebDeviceBridge push notifications", () => {
  it("only asks for permission on an explicit request and does not wait for an absent worker", async () => {
    const { requestPermission, getRegistration } = browser("default");
    expect(await bridge.getWebPushSubscription()).toBeNull();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(await bridge.requestWebPushPermission()).toBe("granted");
    expect(requestPermission).toHaveBeenCalledTimes(1);
    const granted = browser("granted");
    granted.getRegistration.mockResolvedValue(undefined);
    expect(await bridge.getWebPushSubscription()).toBeNull();
    expect(await bridge.subscribeWebPush(btoa(crypto.randomUUID()))).toBeNull();
    expect(getRegistration).not.toHaveBeenCalled();
  });

  it("does not re-prompt denied permission or claim support when notifications are missing", async () => {
    const { requestPermission } = browser("denied");
    expect(await bridge.requestWebPushPermission()).toBe("denied");
    expect(await bridge.getWebPushSubscription()).toBeNull();
    expect(requestPermission).not.toHaveBeenCalled();
    vi.stubGlobal("Notification", undefined);
    expect(await bridge.requestWebPushPermission()).toBeNull();
    expect(await bridge.getWebPushSubscription()).toBeNull();
  });

  it("reads and reuses a subscription without prompting or creating another one", async () => {
    const { requestPermission, subscribe } = browser("granted");
    expect(await bridge.getWebPushSubscription()).toEqual(subscription);
    expect(await bridge.subscribeWebPush(btoa(crypto.randomUUID()))).toEqual(subscription);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("subscribes with the decoded VAPID key when no registration exists", async () => {
    const { getSubscription, subscribe } = browser("granted");
    getSubscription.mockResolvedValue(null);
    const key = crypto.randomUUID();
    expect(await bridge.subscribeWebPush(btoa(key))).toEqual(subscription);
    expect(subscribe).toHaveBeenCalledExactlyOnceWith({
      userVisibleOnly: true,
      applicationServerKey: new TextEncoder().encode(key).buffer,
    });
  });

  it("calls the real subscription's unsubscribe even after revocation and reports failures", async () => {
    const { getSubscription, unsubscribe } = browser("denied");
    unsubscribe.mockResolvedValueOnce(false);
    expect(await bridge.unsubscribeWebPush()).toBe(false);
    expect(await bridge.unsubscribeWebPush()).toBe(true);
    getSubscription.mockResolvedValue(null);
    expect(await bridge.unsubscribeWebPush()).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});

function browser(permission: NotificationPermission) {
  const requestPermission = vi.fn(async () => "granted");
  const unsubscribe = vi.fn(async () => true);
  const current = { toJSON: () => subscription, unsubscribe };
  const getSubscription = vi.fn<() => Promise<typeof current | null>>().mockResolvedValue(current);
  const subscribe = vi.fn(async () => current);
  const pushManager = { getSubscription, subscribe };
  const getRegistration = vi.fn<() => Promise<{ pushManager: typeof pushManager } | undefined>>()
    .mockResolvedValue({ pushManager });
  vi.stubGlobal("Notification", { permission, requestPermission });
  vi.stubGlobal("PushManager", class PushManager {});
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration } });
  return { requestPermission, getRegistration, getSubscription, subscribe, unsubscribe };
}
