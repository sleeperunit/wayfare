/// <reference lib="webworker" />

import { cleanupOutdatedCaches, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { StaleWhileRevalidate } from "workbox-strategies";

declare let self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

registerRoute(
  ({ url }) => url.pathname.startsWith("/api/v1/packs"),
  new StaleWhileRevalidate({
    cacheName: "wayfare-city-packs-v1",
  }),
);

interface WayfarePushMessage {
  readonly kind?: "survey_request" | "question_answered";
  readonly dispatch_id?: string;
  readonly question_id?: string;
  readonly title?: string;
  readonly body?: string;
  readonly url?: string;
}

self.addEventListener("push", (pushEvent: PushEvent) => {
  const payload = parsePushPayload(pushEvent);
  const title = payload.title ?? "Wayfare Tfare Update";
  const body = payload.body ?? "Open Wayfare to view live commuter fare updates.";
  const targetUrl = payload.url ?? "/";

  const options: NotificationOptions & {
    actions?: Array<{ action: string; title: string }>;
  } = {
    body,
    icon: "/icons/icon.svg",
    badge: "/icons/icon.svg",
    tag: payload.dispatch_id ?? payload.question_id ?? "wayfare-notice",
    data: { url: targetUrl, kind: payload.kind, dispatchId: payload.dispatch_id },
  };
  if (payload.kind === "survey_request") {
    options.actions = [
      { action: "answer", title: "Answer (~5s)" },
      { action: "skip", title: "Skip" },
    ];
  } else if (payload.kind === "question_answered") {
    options.actions = [{ action: "view", title: "View Breakdown" }];
  }
  pushEvent.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (clickEvent: NotificationEvent) => {
  clickEvent.notification.close();
  if (clickEvent.action === "skip") {
    return;
  }
  const notificationData = (clickEvent.notification.data ?? {}) as { url?: string };
  const targetPath = notificationData.url ?? "/";
  const absoluteTarget = new URL(targetPath, self.location.origin).href;

  clickEvent.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ("focus" in client) {
          void client.navigate(absoluteTarget);
          return client.focus();
        }
      }
      return self.clients.openWindow(absoluteTarget);
    }),
  );
});

self.addEventListener("message", (messageEvent: ExtendableMessageEvent) => {
  if (messageEvent.data && messageEvent.data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

function parsePushPayload(pushEvent: PushEvent): WayfarePushMessage {
  if (!pushEvent.data) {
    return {};
  }
  try {
    return pushEvent.data.json() as WayfarePushMessage;
  } catch {
    return { body: pushEvent.data.text() };
  }
}
