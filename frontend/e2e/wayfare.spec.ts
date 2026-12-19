import { expect, test } from "@playwright/test";

test.describe("Wayfare simplified spatial PWA flows", () => {
  test("should route all hubs, heal stale 401 identities, reflect submitted fares immediately, and load map modes cleanly", async ({
    page,
    context,
  }) => {
    const questionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const dispatchId = "ffffffff-1111-2222-3333-444444444444";
    const validDeviceId = "12345678-1234-5678-1234-567812345678";
    let questionAnalyzed = false;
    const workerErrors: string[] = [];

    page.on("pageerror", (err) => {
      if (err.message.includes("Worker failed")) {
        workerErrors.push(err.message);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error" && msg.text().includes("Worker failed")) {
        workerErrors.push(msg.text());
      }
    });

    await page.route("https://api.github.com/repos/**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ stargazers_count: 0 }),
      });
    });
    await page.route("**/api/v1/devices/register", async (route) => {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          device_id: validDeviceId,
          timezone: "Africa/Lagos",
          weekly_survey_cap: 2,
          created_at: new Date().toISOString(),
        }),
      });
    });
    await page.route("**/api/v1/devices/presence", async (route) => {
      const devHeader = route.request().headers()["x-device-id"];
      if (devHeader !== validDeviceId) {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "INVALID_SIGNATURE",
              message: "Anonymous device identity is not registered",
              timestamp: new Date().toISOString(),
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, json: { has_push_subscription: false } });
    });
    await page.route("**/api/v1/places/search?*", (route) => route.fulfill({ json: { places: [] } }));
    await page.route("https://photon.komoot.io/api/**", (route) => route.fulfill({ json: { features: [] } }));
    await page.route("**/api/v1/packs", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });
    await page.route("**/api/v1/surveys/pending", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            dispatch_id: dispatchId,
            survey_kind: "live_question",
            origin_label: "Rumuokoro Junction",
            destination_label: "Waterlines Junction",
            currency_code: "NGN",
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          },
        ]),
      });
    });
    await page.route(`**/api/v1/surveys/${dispatchId}/respond`, async (route) => {
      questionAnalyzed = true;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          response_id: "99999999-1111-2222-3333-444444444444",
          dispatch_id: dispatchId,
          question_status: "analyzed",
          is_skipped: false,
        }),
      });
    });
    await page.route(`**/api/v1/questions/${questionId}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          question_id: questionId,
          asker_device_id: validDeviceId,
          pack_id: "ng-abia-umuahia",
          origin_label: "Oil Mill Market",
          destination_label: "Isi Gate Central Hub",
          status: questionAnalyzed ? "analyzed" : "open",
          dispatched_count: 4,
          received_response_count: questionAnalyzed ? 3 : 0,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          asker_notified_at: questionAnalyzed ? new Date().toISOString() : null,
          analysis: questionAnalyzed
            ? {
                currency_code: "NGN",
                sample_count: 3,
                rejected_outlier_count: 1,
                min_fare: 3000,
                p25_fare: 3000,
                median_fare: 3200,
                p75_fare: 3500,
                max_fare: 3500,
                confidence_score: 0.85,
                dominant_conditions: ["traffic_gridlock"],
                mode_medians: { intercity_sienna: 3200 },
                landmark_tips: ["Board at Oil Mill expressway bay"],
              }
            : null,
        }),
      });
    });
    await page.route("**/api/v1/questions/mine", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: "null" }),
    );
    await page.route("**/api/v1/questions*", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
        return;
      }
      if (route.request().method() === "POST") {
        const devHeader = route.request().headers()["x-device-id"];
        if (devHeader !== validDeviceId) {
          await route.fulfill({
            status: 401,
            contentType: "application/json",
            body: JSON.stringify({
              error: {
                code: "INVALID_SIGNATURE",
                message: "Anonymous device identity is not registered",
                timestamp: new Date().toISOString(),
              },
            }),
          });
          return;
        }
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            question_id: questionId,
            asker_device_id: validDeviceId,
            pack_id: "ng-abia-umuahia",
            origin_label: "Oil Mill Market",
            destination_label: "Isi Gate Central Hub",
            status: "open",
            dispatched_count: 4,
            received_response_count: 0,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            cached_summary: {
              currency_code: "NGN",
              sample_count: 1,
              rejected_outlier_count: 0,
              min_fare: 3250,
              p25_fare: 3250,
              median_fare: 3250,
              p75_fare: 3250,
              max_fare: 3250,
              confidence_score: 0.65,
              dominant_conditions: ["normal"],
              mode_medians: { intercity_sienna: 3250 },
              landmark_tips: [],
            },
            analysis: null,
          }),
        });
      }
    });
    await page.route("**/api/v1/routes/updates*", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });
    const snappedWaterlinesToRumuokoro = [
      [7.009962, 4.815535],
      [7.0014, 4.8238],
      [6.9912, 4.8342],
      [6.9886, 4.8468],
      [6.9939, 4.8581],
      [6.9985, 4.86705],
    ];
    const previewLine = (points: number[][]) => [
      points[0], ...snappedWaterlinesToRumuokoro.slice(1, 3),
      ...points.slice(1, -1), snappedWaterlinesToRumuokoro[4], points.at(-1),
    ];
    await page.route("**/api/v1/routes/trace-preview", async (route) => {
      const { waypoints } = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          coordinates: previewLine(waypoints),
          snapped_to_roads: true,
        }),
      });
    });
    let rejectedDraft: unknown;
    await page.route("**/api/v1/routes/trace-edit", async (route) => {
      const reqBody = route.request().postDataJSON();
      if (!rejectedDraft) {
        rejectedDraft = reqBody;
        await route.fulfill({ status: 422, json: { error: { code: "INVALID_TRACE" } } });
        return;
      }
      expect(reqBody).toEqual(rejectedDraft);
      expect(reqBody.snap_to_roads).toBe(true);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          corridor_slug: "waterlines-to-edited-stop",
          pack_id: "ng-nationwide",
          origin_slug: "waterlines",
          destination_slug: "user-stop-edited-destination",
          coordinates: previewLine([reqBody.origin_coords, ...reqBody.waypoints, reqBody.destination_coords]),
          pinged_commuter_count: 3,
          updated_at: new Date().toISOString(),
        }),
      });
    });
    await page.route("**/api/v1/trips", async (route) => {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          submission_id: "77777777-1111-2222-3333-444444444444",
          corridor_id: "88888888-1111-2222-3333-444444444444",
          matched_corridor_slug: "user-oil-mill-to-isi-gate",
          snapped_ratio: null,
          is_duplicate: false,
          created_at: new Date().toISOString(),
        }),
      });
    });

    await page.goto("/");
    const viewport = page.viewportSize()!;

    // 1. Single "Direct" route card ONLY (no secondary Fastest card), zero seeded prices, NO hardcoded "Tell driver"
    await expect(page.getByTestId("itinerary-card")).toHaveCount(1);
    await expect(page.getByTestId("itinerary-card").first()).toContainText("Direct");
    await expect(page.getByTestId("itinerary-card").first()).toContainText("No fare set yet");
    await expect(page.getByTestId("itinerary-card").first()).not.toContainText("Tell driver:");
    await expect(page.getByTestId("set-route-fare-btn")).toBeVisible();
    await expect(page.getByTestId("topbar-github-link")).toHaveAttribute(
      "href",
      /github\.com\/.+\/wayfare/,
    );
    await expect(page.getByTestId("github-star-link")).toContainText("Star on GitHub");
    await expect(page.getByTestId("github-star-link")).toHaveAttribute(
      "href",
      /github\.com\/.+\/wayfare/,
    );
    await expect(page.getByTestId("offline-schematic-svg")).toBeVisible();

    // 2. Cream light mode default, dark depth toggle, dissolve input clear, and route swap work
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.getByTestId("theme-toggle-btn").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.getByTestId("theme-toggle-btn").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.getByTestId("swap-route-btn").click();
    await expect(page.locator("#route-origin")).toHaveValue("Waterlines Junction");

    // 3. Interactive route-line + destination editing on map: Move End + tap waypoint + live street-snapping preview + visible edited route after Save
    const activeLegPath = page.locator("[data-testid='offline-schematic-svg'] path.corridor-flow-dash").first();
    const pathBeforeEdit = await activeLegPath.getAttribute("d");
    await page.getByTestId("toggle-trace-route-btn").click();
    await expect(page.getByTestId("trace-editor-bar")).toBeVisible();
    const svgBox = (await page.getByTestId("offline-schematic-svg").boundingBox())!;
    // Relocate destination pin first via Move End mode
    await page.getByTestId("trace-move-dest-btn").click();
    await page.mouse.click(svgBox.x + svgBox.width * 0.72, svgBox.y + svgBox.height * 0.32);
    // Add an intermediate waypoint
    await page.mouse.click(svgBox.x + svgBox.width * 0.66, svgBox.y + svgBox.height * 0.45);
    const draftSvgPath = page.getByTestId("trace-draft-svg-path");
    await expect(draftSvgPath).toBeVisible();
    // Wait for live street-snapping preview (6 snapped road vertices -> 5 "L" segments)
    await expect
      .poll(async () => ((await draftSvgPath.getAttribute("d")) ?? "").split(" L ").length)
      .toBe(6);
    const previewBeforeSave = await draftSvgPath.getAttribute("d");
    await page.getByTestId("save-traced-route-btn").click();
    await expect(page.getByTestId("trace-editor-bar").getByRole("alert")).toContainText("Could not confirm the snapped route");
    await expect(draftSvgPath).toHaveAttribute("d", previewBeforeSave!);
    await page.getByTestId("save-traced-route-btn").click();
    await expect(page.getByTestId("trace-editor-bar")).not.toBeVisible();
    await expect(page.getByTestId("toast-notice").first()).toContainText("pinged 3 riders");
    // Immediately after saving, the active route line updates to the 6-vertex snapped path and the destination pin sits at the relocated end vertex
    await expect
      .poll(async () => ((await activeLegPath.getAttribute("d")) ?? "").split(" L ").length)
      .toBe(6);
    const savedActiveD = (await activeLegPath.getAttribute("d")) ?? "";
    expect(savedActiveD).not.toBe(pathBeforeEdit);
    const lastSegmentPair = savedActiveD.split(" L ").pop()!.trim();
    const destCircle = page.locator("[data-testid='map-hub-user-stop-edited-destination'] circle").first();
    const destCenter = `${Number(await destCircle.getAttribute("cx")).toFixed(1)} ${Number(await destCircle.getAttribute("cy")).toFixed(1)}`;
    expect(destCenter).toBe(lastSegmentPair);
    const original = page.locator("[data-testid='map-hub-rumuokoro'] circle").first();
    const originalCenter = `${Number(await original.getAttribute("cx")).toFixed(1)} ${Number(await original.getAttribute("cy")).toFixed(1)}`;
    expect(originalCenter).not.toBe(lastSegmentPair);
    const editedCard = page.getByTestId("itinerary-card");
    await expect(editedCard).toContainText("Estimated route");
    await expect(editedCard).toContainText("No fare set yet");
    await expect(editedCard.locator(".mode-badge")).toHaveCount(0);

    // 4. Map views: click stop on Diagram, switch across Nigerian states & corridors via custom dropdown, and test Street Map without worker crash
    await page.getByTestId("map-hub-rumuokoro").click();
    await expect(page.getByTestId("hub-inspector-banner")).toContainText("Rumuokoro");
    await page.getByTestId("region-focus-select").click();
    await expect(page.getByTestId("region-picker-menu")).toBeVisible();
    await page.getByTestId("region-option-rivers-abia").click();
    await expect(page.getByTestId("map-hub-osisioma-junction")).toBeVisible();
    await page.getByTestId("region-focus-select").click();
    await page.getByTestId("region-option-lagos").click();
    await expect(page.getByTestId("map-hub-lagos-oshodi")).toBeVisible();
    await page.getByTestId("view-mode-street").click();
    await expect(page.getByTestId("vector-map-canvas")).toBeVisible();
    await page.waitForTimeout(400);
    expect(workerErrors).toEqual([]);
    await page.getByTestId("view-mode-diagram").click();

    // 4. Simulate active ride motion -> AssistiveTouch button stays 100% inside viewport
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("wayfare:simulate-motion", {
          detail: {
            isTransitLikely: true,
            confidence: 0.94,
            estimatedSpeedMps: 9.2,
            source: "geolocation",
          },
        }),
      );
    });
    const orbButton = page.getByTestId("assistive-orb-button");
    const pausePulseBtn = page.getByTestId("pause-orb-pulse");
    await expect(pausePulseBtn).toBeVisible();
    const orbBox = (await orbButton.boundingBox())!;
    const pauseBox = (await pausePulseBtn.boundingBox())!;
    expect(orbBox.x).toBeGreaterThanOrEqual(0);
    expect(orbBox.x + orbBox.width).toBeLessThanOrEqual(viewport.width);
    expect(pauseBox.x).toBeGreaterThanOrEqual(0);
    expect(pauseBox.x + pauseBox.width).toBeLessThanOrEqual(viewport.width);

    // 5. Submit a cross-city route with optional driver callout & non-multiple-of-50 fare (₦3245) -> formats >59 min in hr/min and displays submitted callout!
    await page.getByTestId("assistive-orb-button").click();
    const transitDialog = page.locator("#transit-log-dialog");
    await expect(transitDialog).toBeVisible();
    await transitDialog.locator("#trip-origin").fill("Oil Mill Market");
    await transitDialog.locator("#trip-destination").fill("Isi Gate Central Hub");
    await transitDialog.locator("#trip-fare").fill("3245");
    await transitDialog.locator("#trip-callout").fill("Drop at Isi Gate flyover");
    await transitDialog.getByRole("button", { name: "Save Route & Fare" }).click();
    await expect(transitDialog).not.toBeVisible();
    await expect(page.getByTestId("itinerary-card").first()).toContainText("₦3245");
    await expect(page.getByTestId("itinerary-card").first()).toContainText(/\d+\s+hrs?/);
    await expect(page.getByTestId("driver-callout-badge")).toContainText(
      "Drop at Isi Gate flyover",
    );

    // 6. Simulate stale 401 deviceId in IndexedDB -> Ask People Nearby self-heals & displays cached fare immediately!
    await page.evaluate(async () => {
      const req = indexedDB.open("wayfare-identity-db", 1);
      await new Promise((resolve) => {
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("identity", "readwrite");
          const getReq = tx.objectStore("identity").get("primary");
          getReq.onsuccess = () => {
            tx.objectStore("identity").put(
              { ...getReq.result, deviceId: "00000000-0000-0000-0000-00000000dead" },
              "primary",
            );
            tx.oncomplete = resolve;
          };
        };
      });
    });
    await page.getByTestId("ask-nearby-btn").click();
    await expect(page.getByTestId("live-question-card")).toBeVisible();
    // Own live question must NOT render a self-reply "Add Fare" button, and MUST survive browser refresh!
    await expect(page.getByTestId("live-question-add-fare-btn")).toHaveCount(0);
    await expect(page.getByTestId("dismiss-live-question-btn")).toBeVisible();
    await expect(page.getByTestId("live-analysis-summary")).toContainText("Median ₦3250");

    // 7. Answer nearby rider question -> Refresh & page reload preserve live question answers and saved fare
    await page.getByTestId("pending-survey-btn").click();
    const surveyDialog = page.getByTestId("micro-survey-dialog");
    await expect(surveyDialog).toBeVisible();
    await surveyDialog.getByRole("button", { name: "₦400" }).click();
    await surveyDialog.getByTestId("submit-survey-btn").click();
    await expect(surveyDialog).not.toBeVisible();
    await page.getByTestId("live-question-card").getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByTestId("live-analysis-summary")).toContainText("Median ₦3200");
    await expect(page.getByTestId("live-analysis-summary")).toContainText("Hold-up (Traffic)");
    await expect(page.getByTestId("confetti-pop")).toBeAttached();

    // Stacked toast notifications fan out on hover and clear cleanly as a stack
    await page.getByTestId("toast-deck").hover();
    if (await page.getByTestId("toast-clear-all-btn").isVisible()) {
      await page.getByTestId("toast-clear-all-btn").click();
    }

    // Reload browser: active Oil Mill -> Isi Gate route, submitted callout, and live question card all persist!
    await page.reload();
    await expect(page.getByTestId("live-question-card")).toBeVisible();
    await expect(page.getByTestId("live-analysis-summary")).toContainText("Median ₦3200");
    await expect(page.getByTestId("itinerary-card").first()).toContainText(/₦3\d{3}/);
    await expect(page.getByTestId("driver-callout-badge")).toContainText(
      "Drop at Isi Gate flyover",
    );

    // 8. Dissolve clear + Offline routing works across previously dead-end stops (FMC Umuahia -> Eleme Junction)
    await context.setOffline(true);
    await page.getByRole("button", { name: "Clear starting location" }).click();
    await expect(page.locator("#route-origin")).toHaveValue("");
    await page.locator("#route-origin").fill("FMC Umuahia");
    await page.locator("#route-destination").fill("Eleme Junction");
    await page.getByTestId("search-routes-btn").click();
    await expect(page.getByTestId("itinerary-card")).toHaveCount(1);
    await expect(page.getByTestId("itinerary-card").first()).toContainText("FMC Umuahia");
    await expect(page.getByTestId("itinerary-card").first()).toContainText("Eleme Junction");
  });

  test("should keep all controls within viewport bounds and minimize route finder cleanly across mobile and widescreen viewports", async ({
    page,
  }) => {
    await page.route("https://api.github.com/repos/**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ stargazers_count: 0 }),
      });
    });
    await page.route("**/api/v1/**", async (route) => {
      const url = route.request().url();
      if (url.includes("/devices/presence")) {
        await route.fulfill({ json: { has_push_subscription: false } });
        return;
      }
      if (url.includes("/devices/register")) {
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            device_id: "12345678-1234-5678-1234-567812345678",
            timezone: "Africa/Lagos",
            weekly_survey_cap: 2,
            created_at: new Date().toISOString(),
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });

    await page.route("**/api/v1/places/search?*", (route) => route.fulfill({ json: { places: [] } }));
    await page.route("https://photon.komoot.io/api/**", (route) => route.fulfill({ json: { features: [] } }));

    const viewports = [
      { label: "narrow-mobile-320", width: 320, height: 568 },
      { label: "standard-mobile-375", width: 375, height: 667 },
      { label: "landscape-mobile-844", width: 844, height: 390 },
      { label: "compact-widescreen-1024", width: 1024, height: 720 },
      { label: "laptop-widescreen-1366", width: 1366, height: 768 },
      { label: "ultrawide-2200", width: 2200, height: 1080 },
    ] as const;

    await page.goto("/");

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(180);

      // Ensure route drawer starts open for each viewport audit
      const pillHandle = page.getByTestId("sheet-detent-btn");
      if ((await pillHandle.getAttribute("aria-expanded")) === "false") {
        await pillHandle.click();
        await page.waitForTimeout(180);
      }

      // 1. Zero horizontal overflow at document level
      const overflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflowPx, `${vp.label}: horizontal overflow`).toBeLessThanOrEqual(0);

      // 2. Key persistent controls stay strictly inside viewport bounds
      for (const selector of [
        ".floating-topbar",
        "[data-testid='topbar-github-link']",
        "[data-testid='theme-toggle-btn']",
        "[data-testid='open-preferences-btn']",
        ".map-hud-top",
        "[data-testid='command-dock']",
        "[data-testid='sheet-detent-btn']",
        "[data-testid='assistive-orb-button']",
      ]) {
        const box = await page.locator(selector).boundingBox();
        expect(box, `${vp.label}: ${selector} exists`).not.toBeNull();
        expect(box!.x, `${vp.label}: ${selector} left`).toBeGreaterThanOrEqual(-1);
        expect(box!.y, `${vp.label}: ${selector} top`).toBeGreaterThanOrEqual(-1);
        expect(
          box!.x + box!.width,
          `${vp.label}: ${selector} right`,
        ).toBeLessThanOrEqual(vp.width + 1);
        expect(
          box!.y + box!.height,
          `${vp.label}: ${selector} bottom`,
        ).toBeLessThanOrEqual(vp.height + 1);
      }

      const hud = page.locator(".map-hud-top");
      expect(await hud.evaluate((element) => element.scrollWidth - element.clientWidth), `${vp.label}: all map actions fit`).toBe(0);
      if (vp.width < 960) {
        expect((await hud.boundingBox())!.height, `${vp.label}: map actions fit one row`).toBeLessThan(50);
      }

      // 3. Drag the top pill downward to minimize the route finder and expand the map view
      const handleBox = (await pillHandle.boundingBox())!;
      const startX = handleBox.x + handleBox.width / 2;
      const startY = handleBox.y + handleBox.height / 2;
      const dragDownTargetY = Math.min(vp.height - 16, startY + Math.max(90, Math.round(vp.height * 0.38)));
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX, dragDownTargetY, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(240);

      await expect(pillHandle).toHaveAttribute("aria-expanded", "false");
      const minimizedDockBox = (await page.getByTestId("command-dock").boundingBox())!;
      expect(
        minimizedDockBox.height,
        `${vp.label}: minimized dock height`,
      ).toBeLessThanOrEqual(84);

      // 4. Entering Edit Route mode keeps trace toolbar inside viewport and non-overlapping with top HUD
      await page.getByTestId("toggle-trace-route-btn").click();
      const traceBox = (await page.getByTestId("trace-editor-bar").boundingBox())!;
      const hudBox = (await page.locator(".map-hud-top").boundingBox())!;
      expect(traceBox.x, `${vp.label}: trace bar left`).toBeGreaterThanOrEqual(-1);
      expect(
        traceBox.x + traceBox.width,
        `${vp.label}: trace bar right`,
      ).toBeLessThanOrEqual(vp.width + 1);
      expect(
        traceBox.y + traceBox.height,
        `${vp.label}: trace bar bottom`,
      ).toBeLessThanOrEqual(vp.height + 1);

      const overlapsHud = !(
        traceBox.x + traceBox.width <= hudBox.x ||
        traceBox.x >= hudBox.x + hudBox.width ||
        traceBox.y + traceBox.height <= hudBox.y ||
        traceBox.y >= hudBox.y + hudBox.height
      );
      expect(overlapsHud, `${vp.label}: trace bar must not collide with map HUD`).toBe(false);

      // 5. Exit trace mode and drag the pill upward (or click on desktop) to restore the drawer
      await page.getByTestId("toggle-trace-route-btn").click();
      const minHandleBox = (await pillHandle.boundingBox())!;
      const minX = minHandleBox.x + minHandleBox.width / 2;
      const minY = minHandleBox.y + minHandleBox.height / 2;
      if (vp.width < 960) {
        await page.mouse.move(minX, minY);
        await page.mouse.down();
        await page.mouse.move(minX, Math.max(80, minY - Math.round(vp.height * 0.42)), { steps: 8 });
        await page.mouse.up();
      } else {
        await pillHandle.click();
      }
      await page.waitForTimeout(220);
      await expect(pillHandle).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByTestId("itinerary-card").first()).toBeVisible();
    }
  });
});
