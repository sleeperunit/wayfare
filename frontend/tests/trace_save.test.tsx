import "fake-indexeddb/auto";
import { act, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { TracedRouteSavePayload, TransitMap } from "../src/components/TransitMap";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import { saveRegisteredDeviceId } from "../src/storage/anonymous_identity";
import * as storage from "../src/storage/offline_store";
import { loadLastRoute, saveLastRoute, type RouteSelection } from "../src/storage/route_selection";
import type { RouteLegOption } from "../src/types";

let map: ComponentProps<typeof TransitMap>;
vi.mock("../src/components/TransitMap", () => ({
  TransitMap: (props: ComponentProps<typeof TransitMap>) => {
    map = props;
    return null;
  },
}));

const submit = vi.fn<(body: unknown) => Promise<Response>>();
const selection = { originQuery: "Waterlines", destinationQuery: "Rumuokoro", originPin: null, destinationPin: null };
const moved = [6.9842214, 4.8755823] as const;
const waypoint = [6.9912, 4.8342] as const;
const receipt = {
  corridor_slug: "waterlines-to-edited-stop", pack_id: "ng-nationwide", origin_slug: "waterlines",
  destination_slug: "user-stop-edited-destination", pinged_commuter_count: 3, updated_at: "2026-12-01T12:00:00Z",
};

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/routes/trace-edit")) return submit(JSON.parse(String(options.body)));
    if (url.endsWith("/devices/presence")) return Response.json({ has_push_subscription: false });
    return Response.json([]);
  });
  await saveRegisteredDeviceId("11111111-2222-3333-4444-555555555555");
});

afterEach(() => {
  submit.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("trace save persistence", () => {
  it("rejects failed or unconfirmed snaps without publishing geometry, pins, notifications or server details", async () => {
    const [leg] = await openRoute();
    const draft = trace(leg!);
    const { originCoords, preSnappedCoordinates: coordinates } = draft;
    const originalPacks = map.packs;
    const originalCache = await storage.loadCachedPacks();
    const responses = [
      Response.json({ detail: "internal provider text" }, { status: 503 }),
      Response.json({ ...receipt, coordinates, snapped_to_roads: false }),
        Response.json({ ...receipt, coordinates, road_section: coordinates }),
      Response.json({ ...receipt, coordinates, corridor_slug: "" }),
      Response.json({ ...receipt, coordinates: [moved, waypoint, originCoords] }),
      Response.json({ ...receipt, coordinates: [originCoords, [181, 4.8], waypoint, moved] }),
      Response.json({ ...receipt, coordinates: [originCoords, moved] }),
      Response.json({ ...receipt, coordinates: [originCoords, waypoint, [6.984221, 4.875582]] }),
      Response.json({ ...receipt, coordinates: [originCoords, waypoint, waypoint, moved] }),
    ];
    submit.mockRejectedValueOnce(new Error("internal provider text"));
    for (const response of responses) submit.mockResolvedValueOnce(response);
    for (let attempt = 0; attempt <= responses.length; attempt += 1) {
      await act(async () => {
        await expect(map.onSaveTracedRoute!(draft)).rejects.toThrow(/^Could not confirm the snapped route\. Try again/);
      });
    }
    expect(submit).toHaveBeenCalledTimes(responses.length + 1);
    expect(map.packs).toBe(originalPacks);
    expect(await storage.loadCachedPacks()).toEqual(originalCache);
    expect(loadLastRoute()).toEqual(selection);
    expect(sessionStorage.getItem("wayfare-seen-route-updates")).toBeNull();
    expect(screen.queryByTestId("toast-notice")).toBeNull();
  });

  it("persists the confirmed street line and binds a moved end to its query alias after reload", async () => {
    const [leg] = await openRoute();
    const draft = trace(leg!);
    const coordinates = draft.preSnappedCoordinates;
    submit.mockResolvedValueOnce(Response.json({ ...receipt, coordinates }));
    await act(() => map.onSaveTracedRoute!(draft));
    expect(submit).toHaveBeenCalledWith({
      corridor_slug: leg!.corridorSlug, origin_label: leg!.originName, destination_label: leg!.destinationName,
      origin_coords: draft.originCoords, destination_coords: moved, waypoints: [waypoint], snap_to_roads: true,
    });
    expect(loadLastRoute()).toEqual({
      ...selection, destinationPin: {
        label: selection.destinationQuery, longitude: moved[0], latitude: moved[1],
        stopSlug: receipt.destination_slug, nearestStopSlug: receipt.destination_slug,
      },
    });
    expect(map.activeItinerary?.legs).toMatchObject([{ destinationSlug: receipt.destination_slug, coordinates }]);
    expect(await cachedCorridor(receipt.corridor_slug)).toMatchObject({ coordinates, has_pending_trace: false });
    expect(screen.getByTestId("toast-notice").textContent).toContain("pinged 3 riders");
    expect(sessionStorage.getItem("wayfare-seen-route-updates")).toContain(receipt.corridor_slug);
  });

  it("retains a short final-leg move at the same stop without replacing the selected origin", async () => {
    const origin = BUNDLED_CITY_PACKS[0]!.stops.find((stop) => stop.slug === "choba-uniport")!;
    const originPin = {
      label: "UniPort", longitude: origin.longitude, latitude: origin.latitude,
      nearestStopSlug: origin.slug, stopSlug: origin.slug,
    };
    const legs = await openRoute({ originQuery: originPin.label, originPin, destinationQuery: "Mile 1", destinationPin: null });
    expect(legs.length).toBeGreaterThan(1);
    const last = legs.at(-1)!;
    const stop = map.packs.flatMap((pack) => pack.stops).find((stop) => stop.slug === last.destinationSlug)!;
    const newEnd = [stop.longitude + 0.00005, stop.latitude] as const;
    const coordinates = [last.coordinates[0]!, newEnd];
    submit.mockResolvedValueOnce(Response.json({
      ...receipt, origin_slug: last.originSlug, destination_slug: stop.slug, corridor_slug: last.corridorSlug,
      coordinates, pack_id: stop.pack_id,
    }));
    await act(() => map.onSaveTracedRoute!({ ...trace(last, newEnd), waypoints: [], preSnappedCoordinates: coordinates }));
    expect(loadLastRoute()).toMatchObject({
      originPin, destinationPin: { label: "Mile 1", stopSlug: stop.slug, longitude: newEnd[0], latitude: newEnd[1] },
    });
  });

  it("leaves the previous line and pins intact if device storage fails and allows a retry", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const [leg] = await openRoute();
    const draft = { ...trace(leg!), snapToRoads: false };
    const before = map.packs;
    vi.spyOn(storage, "saveCachedPacks").mockRejectedValueOnce(new DOMException("Quota", "QuotaExceededError"));
    await act(async () => {
      await expect(map.onSaveTracedRoute!(draft)).rejects.toThrow(/Check available storage/);
    });
    expect(map.packs).toBe(before);
    expect(loadLastRoute()).toEqual(selection);
    expect(screen.queryByTestId("toast-notice")).toBeNull();
    await act(() => map.onSaveTracedRoute!(draft));
    expect(screen.getByTestId("toast-notice").textContent).toContain("on this device only");
    expect(submit).not.toHaveBeenCalled();
  });

  it("requires an explicit manual line offline and clears its pending marker after a confirmed edit", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const [leg] = await openRoute();
    const draft = trace(leg!, leg!.coordinates.at(-1)!);
    await expect(map.onSaveTracedRoute!(draft)).rejects.toThrow(/turn off Snap to streets/);
    const manual = { ...draft, snapToRoads: false, isDestinationEdited: false };
    const coordinates = [draft.originCoords, waypoint, draft.destinationCoords];
    await act(() => map.onSaveTracedRoute!(manual));
    expect(submit).not.toHaveBeenCalled();
    expect(await cachedCorridor(draft.corridorSlug!)).toMatchObject({ coordinates, has_pending_trace: true });
    expect(screen.getByTestId("toast-notice").textContent).toContain("on this device only");
    online.mockReturnValue(true);
    submit.mockResolvedValueOnce(Response.json({
      ...receipt, corridor_slug: draft.corridorSlug, destination_slug: draft.destinationSlug,
      coordinates, snapped_to_roads: false,
    }));
    await act(() => map.onSaveTracedRoute!(manual));
    expect(await cachedCorridor(draft.corridorSlug!)).toMatchObject({ coordinates, has_pending_trace: false });
    expect(loadLastRoute()).toEqual(selection);
  });

  it.each([["UniPort", "Mile 1"], ["FMC Umuahia", "Okpara Square"]])(
    "does not bind a moved transfer to the final destination of %s to %s", async (originQuery, destinationQuery) => {
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      const before = { ...selection, originQuery, destinationQuery };
      const legs = await openRoute(before);
      expect(legs.length).toBeGreaterThan(1);
      await act(() => map.onSaveTracedRoute!({ ...trace(legs[0]!), snapToRoads: false }));
      expect(loadLastRoute()).toEqual(before);
      expect(map.activeItinerary?.legs.at(-1)?.destinationSlug).toBe(legs.at(-1)?.destinationSlug);
    },
  );
});

async function openRoute(route: RouteSelection = selection) {
  saveLastRoute(route);
  render(<App />);
  await waitFor(async () => expect((await storage.loadCachedPacks()).length).toBeGreaterThan(0));
  return map.activeItinerary!.legs;
}

function trace(leg: RouteLegOption, destinationCoords: readonly [number, number] = moved): TracedRouteSavePayload {
  const originCoords = leg.coordinates[0]!;
  return {
    corridorSlug: leg.corridorSlug, originSlug: leg.originSlug, destinationSlug: leg.destinationSlug,
    originLabel: leg.originName, destinationLabel: leg.destinationName, originCoords, destinationCoords,
    isDestinationEdited: true, waypoints: [waypoint], snapToRoads: true,
    preSnappedCoordinates: [originCoords, [7.0014, 4.8238], waypoint, [6.9939, 4.8581], destinationCoords],
  };
}

async function cachedCorridor(slug: string) {
  return (await storage.loadCachedPacks()).flatMap((pack) => pack.corridors).find((route) => route.slug === slug);
}
