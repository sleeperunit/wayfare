import { expect, test } from "@playwright/test";

const origin = "Oshodi Transport Interchange";
const destination = "Ajah Roundabout (Lagos)";

const marketGate = {
  id: "gate-yaba", name: "Market Gate", kind: "entrance", state: "lagos", locality: "Yaba", address: "",
  aliases: ["Market entrance"], latitude: 6.51, longitude: 3.38, source: "community", attribution: "Wayfare community",
};

test("shares a restored pin preview with Show Route and identifies the unmatched end", async ({ page }) => {
  const pin = { label: "Test pin", longitude: 6.972364, latitude: 5.412527, nearestStopSlug: "" };
  const coordinates = [[pin.longitude, pin.latitude], [3.565154, 6.469806]];
  const section = [[6.973195, 5.414207], [5.123, 6.34], coordinates[1]];
  await page.addInitScript((saved) => localStorage.setItem("wayfare-last-route", JSON.stringify(saved)), {
    originQuery: pin.label, originPin: pin, destinationQuery: destination, destinationPin: null,
  });
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: [] }));
  const previews: unknown[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/routes/trace-preview", async (route) => {
    previews.push(route.request().postDataJSON());
    await pending;
    await route.fulfill({ json: {
      coordinates, snapped_to_roads: false, failure_reason: "no_segment", unmatched_waypoint: 0, road_section: section,
    } });
  });
  await page.goto("/");
  const card = page.getByTestId("itinerary-card");
  await expect(card).toContainText("No road directions yet.");
  const road = page.locator("path.corridor-flow-dash");
  await expect(road).toHaveCount(0);
  await expect.poll(() => previews.length).toBe(1);
  await page.getByTestId("search-routes-btn").click();
  await expect(card).toContainText(pin.label);
  release();
  const hint = page.getByText(/starts about 210 m from your starting pin/);
  await expect(road).toHaveAttribute("d", /^M [^L]+L [^L]+L [^L]+$/);
  await expect(card).toContainText("Driving route only");
  await expect(hint).toBeVisible();
  await page.getByTestId("search-routes-btn").click();
  await expect(hint).toBeVisible();
  expect(previews).toEqual([{ waypoints: coordinates, snap_to_roads: true, include_road_section: true }]);
  await page.locator("#route-origin").fill("Different place");
  await expect(hint).toHaveCount(0);
});

test("dragging a destination consumes Move End and cannot save an unmatched pin as a road", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 790 });
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/routes/trace-preview", (route) => {
    const { waypoints } = route.request().postDataJSON();
    return route.fulfill({ json: {
      coordinates: waypoints, snapped_to_roads: false, failure_reason: "no_segment", unmatched_waypoint: waypoints.length - 1,
    } });
  });
  await page.goto("/");
  await page.getByTestId("toggle-trace-route-btn").click();
  const move = page.getByTestId("trace-move-dest-btn");
  await move.click();
  const pin = page.getByTestId("map-hub-waterlines").locator("circle[stroke]");
  const initial = (await pin.boundingBox())!;
  await page.mouse.move(initial.x + initial.width / 2, initial.y + initial.height / 2);
  await page.mouse.down();
  await page.mouse.move(initial.x + 70, initial.y - 40, { steps: 8 });
  await page.mouse.up();
  await expect(move).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("trace-editor-bar").getByRole("alert")).toContainText("within 25 m of the end pin");
  await expect(page.getByTestId("save-traced-route-btn")).toBeDisabled();
  await expect(page.getByTestId("trace-draft-svg-path")).toHaveCount(0);
  const moved = (await pin.boundingBox())!;
  expect(moved.x + moved.width / 2).toBeCloseTo(initial.x + 70, 0);
  await page.getByRole("button", { name: "Snap to streets" }).click();
  await expect(page.getByRole("button", { name: "Save manual line" })).toBeEnabled();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByTestId("save-traced-route-btn")).toBeDisabled();
  expect((await pin.boundingBox())!.x).toBeCloseTo(initial.x, 0);
});

test("distinguishes landmarks, keeps the chosen coordinates through swap and opens the same fare form", async ({ page }) => {
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: [] }));
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("https://photon.komoot.io/api/**", (route) => route.fulfill({ json: { features: [] } }));
  await page.route("**/api/v1/places/search?*", (route) => route.fulfill({ json: {
    places: [marketGate, { ...marketGate, id: "gate-jabi", latitude: 9.07, longitude: 7.42, state: "fct", locality: "Jabi" }],
  } }));
  await page.goto("/");
  const from = page.locator("#route-origin");
  await from.fill("Market Gate");
  await page.getByTestId("search-routes-btn").click();
  await expect(page.getByText(/Choose a specific result/)).toBeVisible();
  await expect(page.getByTestId("itinerary-card")).toHaveCount(0);
  await from.click();
  await expect(page.getByText(/Map places.*Wayfare community/)).toBeVisible();
  await page.getByRole("option", { name: /Market Gate .*Jabi, FCT/ }).click();
  await expect(page.getByTestId("itinerary-card")).toContainText("Estimated route");
  await page.getByTestId("swap-route-btn").click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("wayfare-last-route")!));
  expect(saved.destinationPin).toMatchObject({ label: "Market Gate", latitude: 9.07, longitude: 7.42 });
  await page.getByTestId("set-route-fare-btn").click();
  await expect(page.locator("#trip-destination")).toHaveValue("Market Gate");
  await page.locator("#trip-origin").fill("Market Gate");
  await page.getByRole("option", { name: /Market Gate .*Yaba, Lagos/ }).click();
  await expect(page.locator("#trip-origin")).toHaveValue("Market Gate");
});

test("a slow fallback does not hide a directory match or bury it under provider notices", async ({ page }) => {
  const credit = "Overture Maps Foundation Places 2026-12-16.0 (normalized); Meta [CDLA-Permissive-2.0]";
  const school = { ...marketGate, name: "Hilltop School", kind: "school", source: "overture", attribution: credit };
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: [] }));
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/places/search?*", (route) => route.fulfill({ json: { places: [school] } }));
  let finishFallback!: () => void;
  const pending = new Promise<void>((resolve) => { finishFallback = resolve; });
  await page.route("https://photon.komoot.io/api/**", async (route) => {
    await pending;
    await route.fulfill({ json: { features: [] } });
  });
  await page.goto("/");
  const fallback = page.waitForRequest("https://photon.komoot.io/api/**");
  await page.locator("#route-origin").fill(school.name);
  await fallback;
  try {
    const match = page.getByRole("option", { name: /Hilltop School/ });
    await expect(match).toBeVisible({ timeout: 2000 });
    await expect(match).toHaveAttribute("aria-description", credit);
    const sources = page.getByRole("link", { name: "Overture Maps", exact: true });
    await expect(sources).toHaveAttribute("href", "/place-sources.html");
    await expect(sources).toHaveAttribute("title", credit);
  } finally {
    finishFallback();
  }
});

test("downloads a state in Settings and uses it offline in route and fare suggestions", async ({ page, context }) => {
  const searches: string[] = [];
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/places/offline?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("state")).toBe("lagos");
    expect(params.get("limit")).toBe("1000");
    const result = params.get("after") === "opaque+/="
      ? { places: [marketGate], next_cursor: null }
      : { places: [{ ...marketGate, id: "pier", name: "Quay", aliases: [] }], next_cursor: "opaque+/=" };
    return route.fulfill({ json: result });
  });
  await page.goto("/");
  await page.getByTestId("open-preferences-btn").click();
  const settings = page.getByTestId("preferences-popover");
  await settings.getByRole("button", { name: /Offline places by state/ }).click();
  const states = settings.getByRole("combobox", { name: "Find a state or the FCT" });
  await states.fill("lag");
  await states.press("Enter");
  await expect(settings.getByRole("button", { name: /Offline places by state/ })).toContainText("Lagos");
  await settings.getByText("Download places").click();
  await expect(settings.getByText(/2 places saved.*Wayfare community/)).toBeVisible();
  await settings.getByRole("button", { name: "Close settings" }).click();
  page.on("request", (request) => {
    if (/places\/search|photon\.komoot/.test(request.url())) searches.push(request.url());
  });
  await context.setOffline(true);
  await page.locator("#route-origin").fill("Market entrance");
  await page.getByRole("option", { name: /Market Gate .*Yaba/ }).click();
  await page.getByTestId("set-route-fare-btn").click();
  await expect(page.locator("#trip-origin")).toHaveValue("Market Gate");
  await page.locator("#trip-destination").fill("Qua");
  await page.getByRole("option", { name: /Quay .*Yaba/ }).click();
  await expect(page.locator("#trip-destination")).toHaveValue("Quay");
  expect(searches).toEqual([]);
});

test("keeps the rider's search and fare actions together through a delayed startup sync", async ({ page }) => {
  let releaseCatalog!: () => void;
  const delayedCatalog = new Promise<void>((resolve) => { releaseCatalog = resolve; });
  const deviceId = crypto.randomUUID();
  await page.route("https://**/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/places/search")) return route.fulfill({ json: { places: [] } });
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
  await page.route("https://photon.komoot.io/api/**", (route) => route.fulfill({ json: { features: [] } }));
  const catalog = page.waitForRequest("**/api/v1/packs");
  await page.goto("/");
  await catalog;
  const card = page.getByTestId("itinerary-card");
  await expect(card).toContainText("Rumuokoro Junction");
  await page.getByRole("button", { name: "Lagos: Oshodi to Ajah" }).click();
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
