import { expect, test } from "@playwright/test";

const origin = "Oshodi Transport Interchange";
const destination = "Lekki / Ajah Roundabout";

test("keeps the rider's search and fare actions together through a delayed startup sync", async ({ page }) => {
  let releaseCatalog!: () => void;
  const delayedCatalog = new Promise<void>((resolve) => { releaseCatalog = resolve; });
  const deviceId = crypto.randomUUID();
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/packs")) await delayedCatalog;
    if (path.endsWith("/devices/register")) return route.fulfill({ json: { device_id: deviceId } });
    if (path.endsWith("/devices/presence")) return route.fulfill({ json: { has_push_subscription: false } });
    if (path.endsWith("/questions/mine")) return route.fulfill({ body: "null" });
    if (path.endsWith("/questions") && request.method() === "POST") {
      return route.fulfill({ json: {
        question_id: crypto.randomUUID(), asker_device_id: deviceId, status: "open", dispatched_count: 0,
        expires_at: new Date(Date.now() + 600_000).toISOString(), analysis: null,
      } });
    }
    return route.fulfill({ json: [] });
  });
  const catalog = page.waitForRequest("**/api/v1/packs");
  await page.goto("/");
  await catalog;
  const card = page.getByTestId("itinerary-card");
  await expect(card).toContainText("Rumuokoro Junction");
  await page.getByRole("button", { name: "Lagos: Oshodi to Lekki" }).click();
  await expect(card).toContainText(origin);
  const startup = page.waitForResponse("**/api/v1/questions/mine");
  releaseCatalog();
  await startup;
  await expect(page.locator("#route-origin")).toHaveValue(origin);
  await expect(card).toContainText(destination);
  await card.getByTestId("set-route-fare-btn").click();
  await expect(page.locator("#trip-origin")).toHaveValue(origin);
  await expect(page.locator("#trip-destination")).toHaveValue(destination);
  await page.keyboard.press("Escape");
  const posted = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/questions"));
  await card.getByTestId("ask-nearby-btn").click();
  expect((await posted).postDataJSON()).toMatchObject({ origin_label: origin, destination_label: destination });
  await page.locator("#route-destination").fill("UnlistedXYZq987");
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId("set-route-fare-btn")).toHaveCount(0);
  await page.getByTestId("search-routes-btn").click();
  await expect(page.getByTestId("ask-nearby-btn")).toBeDisabled();
  await expect(page.getByTestId("set-route-fare-btn")).toHaveText("Add Route & Fare");
});
