import { expect, test } from "@playwright/test";

test.use({
  viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true,
  serviceWorkers: "block", reducedMotion: "reduce",
});

test("a small screen keeps the report and retry reachable without registering another device", async ({ page }) => {
  const requestKeys: string[] = [];
  let registrations = 0;
  await page.addInitScript(() => { Reflect.deleteProperty(Navigator.prototype, "serviceWorker"); });
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/styles/liberty", (route) => route.fulfill({ json: { version: 8, sources: {}, layers: [] } }));
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/devices/register")) {
      registrations += 1;
      return route.fulfill({ status: 201, json: { device_id: crypto.randomUUID() } });
    }
    if (path.endsWith("/devices/presence")) return route.fulfill({ json: { has_push_subscription: false } });
    if (path.endsWith("/questions/mine")) return route.fulfill({ body: "null" });
    if (path.endsWith("/places/reports")) {
      requestKeys.push(request.headers()["idempotency-key"] ?? "");
      if (requestKeys.length === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ status: 202, json: { report_id: crypto.randomUUID() } });
    }
    return route.fulfill({ json: [] });
  });

  await page.goto("/");
  await page.getByTestId("view-mode-street").click();
  await expect(page.getByText("Tap the map to drop a pin")).toBeVisible();
  const map = page.getByTestId("vector-map-canvas");
  const suggest = page.getByRole("button", { name: "Suggest a place" });
  // The centre of the initial route is a stop, not a background pin.
  await map.tap({ position: { x: 85, y: 124 } });
  await suggest.tap();
  const dialog = page.getByRole("dialog", { name: "Suggest a place" });
  const submit = dialog.getByRole("button", { name: "Submit for review" });
  await dialog.getByLabel("Public place name").fill("Central Market");
  const category = dialog.getByRole("button", { name: /Place category/ });
  await category.tap();
  await dialog.getByRole("option", { name: "Market" }).tap();
  await expect(category).toContainText("Market");
  expect(requestKeys).toHaveLength(0);
  await submit.tap();
  await expect(dialog.getByRole("alert")).toBeVisible();

  for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }]) {
    await page.setViewportSize(viewport);
    await expect(dialog).toBeInViewport({ ratio: 0.99 });
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await dialog.getByRole("button", { name: "Cancel" }).tap({ trial: true });
    await submit.tap({ trial: true });
  }
  await submit.tap();
  await expect(page.getByText("Place submitted for review.")).toBeVisible();
  expect(requestKeys[0]).toBeTruthy();
  expect(requestKeys).toEqual([requestKeys[0], requestKeys[0]]);
  expect(registrations).toBe(1);

  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole("button", { name: "Close stop card" }).tap();
  await map.tap({ position: { x: 105, y: 124 } });
  await suggest.tap();
  await expect(dialog.getByLabel("Public place name")).toHaveValue("");
});
