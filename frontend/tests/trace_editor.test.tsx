import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as routing from "../src/api/road_snapper";
import { TransitMap, type TracedRouteSavePayload } from "../src/components/TransitMap";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import type { ItineraryResult } from "../src/types";

const route = findOfflineItineraries(BUNDLED_CITY_PACKS, "Waterlines", "Rumuokoro")[0]!;
const leg = { ...route.legs[0]!, roadWaypoints: undefined };
const trip = { ...route, legs: [leg] };
const via = [7.01, 4.846] as const;
const turn = [7.003, 4.827] as const;
const snapped: typeof routing.snapWaypointsToStreets = async (points) => ({
  coordinates: [points[0]!, turn, ...points.slice(1)], didSnap: true,
});
const tap = { button: 0, pointerId: 8, clientX: 622, clientY: 345 };
const diagram = () => screen.getByTestId("offline-schematic-svg");
const toggle = () => screen.getByTestId("toggle-trace-route-btn");
const moveEnd = () => screen.getByTestId("trace-move-dest-btn");
const save = () => screen.getByTestId<HTMLButtonElement>("save-traced-route-btn");
const snap = () => screen.getByRole<HTMLButtonElement>("button", { name: "Snap to streets" });
const draft = () => screen.queryByTestId("trace-draft-svg-path")?.getAttribute("d");

afterEach(() => vi.restoreAllMocks());

describe("strict route editing", () => {
  it.each([
    ["no_segment", 0, "the start pin"], ["no_segment", 1, "waypoint 1"],
    ["no_segment", 2, "the end pin"], ["no_route", undefined, "No road connects"],
  ] as const)("keeps %s at point %s out of the saved route", async (failureReason, unmatchedWaypoint, message) => {
    const preview = vi.spyOn(routing, "snapWaypointsToStreets").mockImplementation(async (points) => ({
      didSnap: false, coordinates: points, failureReason, unmatchedWaypoint,
      roadSection: [points[0]!, turn, points.at(-1)!],
    }));
    const { submit } = open();
    tapRoute();
    expect(save().disabled).toBe(true);
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(draft()).toBeUndefined();
    fireEvent.click(save());
    expect(submit).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledOnce();
    fireEvent.click(snap());
    expect(save().textContent).toBe("Save manual line");
    fireEvent.click(save());
    await screen.findByText("Edit Route");
    expect(submit.mock.calls[0]![0]).toMatchObject({ snapToRoads: false, preSnappedCoordinates: preview.mock.calls[0]![0] });
  });

  it("retries a transient preview and preserves the snapped curve across a rejected save", async () => {
    const preview = vi.spyOn(routing, "snapWaypointsToStreets").mockRejectedValueOnce(new Error("timeout"))
      .mockImplementation(snapped);
    const { submit } = open();
    submit.mockRejectedValueOnce(new Error("Could not confirm the snapped route."));
    tapRoute();
    fireEvent.click(await screen.findByRole("button", { name: "Retry snap" }));
    expect(save().disabled).toBe(true);
    await screen.findByText(/Snapped · 1 point/);
    const curve = draft();
    expect(curve?.split(" L ")).toHaveLength(4);
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toContain("Could not confirm");
    expect(draft()).toEqual(curve);
    fireEvent.click(save());
    await screen.findByText("Edit Route");
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it("uses the same ordered stops to preview and save an end move", async () => {
    const display = Promise.withResolvers<routing.RoadPreview>();
    const preview = vi.spyOn(routing, "snapWaypointsToStreets").mockImplementation((points, signal, purpose) =>
      purpose === "display" ? display.promise : snapped(points, signal, purpose));
    const roadWaypoints = [leg.coordinates[0]!, via, leg.coordinates.at(-1)!];
    const { submit } = open({ ...trip, legs: [{ ...leg, roadWaypoints }] });
    fireEvent.click(moveEnd());
    tapRoute();
    await screen.findByText("End snapped");
    await waitFor(() => expect(preview.mock.calls.some((call) => call[2] === "display")).toBe(true));
    await act(async () => display.resolve(await snapped(roadWaypoints)));
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await screen.findByText("Edit Route");
    const payload = submit.mock.calls[0]![0];
    expect(payload.waypoints).toEqual([via]);
    expect(preview.mock.calls.find((call) => call[2] !== "display")![0]).toEqual([payload.originCoords, via, payload.destinationCoords]);
    expect(payload.preSnappedCoordinates).toEqual([payload.originCoords, turn, via, payload.destinationCoords]);
  });

  it("ignores stale previews and never falls back to a manual save when the connection drops", async () => {
    const first = Promise.withResolvers<routing.RoadPreview>();
    const preview = vi.spyOn(routing, "snapWaypointsToStreets").mockReturnValueOnce(first.promise).mockImplementation(snapped);
    const { change } = open();
    tapRoute();
    await waitFor(() => expect(preview).toHaveBeenCalledOnce());
    tapRoute(640);
    expect(preview.mock.calls[0]![1]?.aborted).toBe(true);
    await act(async () => first.resolve(await snapped(preview.mock.calls[0]![0])));
    expect(save().disabled).toBe(true);
    expect(draft()).toBeUndefined();
    await screen.findByText(/Snapped · 2 points/);
    change(trip, false);
    expect(save().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Reconnect");
    fireEvent.click(snap());
    expect(save().disabled).toBe(false);
    expect(snap().disabled).toBe(true);
  });

  it("locks a saving draft and does not close a new journey when the old save finishes", async () => {
    const pending = Promise.withResolvers<void>();
    const { submit, change } = open(trip, false);
    submit.mockReturnValueOnce(pending.promise);
    tapRoute();
    fireEvent.click(save());
    for (const button of [toggle(), moveEnd(), snap(), save(), screen.getByText("Undo"), screen.getByText("Cancel")]) {
      expect(button.hasAttribute("disabled")).toBe(true);
    }
    tapRoute(675);
    expect(screen.getByText("Tap route (1)")).toBeTruthy();
    change(findOfflineItineraries(BUNDLED_CITY_PACKS, "Rumuokoro", "Waterlines")[0]!, false);
    expect(screen.queryByTestId("trace-editor-bar")).toBeNull();
    fireEvent.click(toggle());
    expect(save().disabled).toBe(true);
    tapRoute(635);
    const replacement = draft();
    await act(async () => pending.resolve());
    expect(draft()).toBe(replacement);
    expect(save().disabled).toBe(false);
    change(null, false);
    expect(screen.queryByTestId("trace-editor-bar")).toBeNull();
  });

  it("clears the draft if the transfer changes but not when the road gains detail", () => {
    const multi = findOfflineItineraries(BUNDLED_CITY_PACKS, "UniPort", "Mile 1")[0]!;
    const { change } = open(multi, false);
    tapRoute();
    const first = multi.legs[0]!;
    const refined = { ...first, coordinates: [first.coordinates[0]!, via, first.coordinates.at(-1)!] };
    change({ ...multi, legs: [refined, ...multi.legs.slice(1)] }, false);
    expect(screen.getByText("Tap route (1)")).toBeTruthy();
    change({ ...multi, legs: [{ ...first, destinationSlug: "another-stop" }, ...multi.legs.slice(1)] }, false);
    expect(screen.queryByTestId("trace-editor-bar")).toBeNull();
  });

  it("ignores cancelled diagram gestures and undoes a drag before removing earlier waypoints", async () => {
    const { submit } = open(trip, false);
    fireEvent.pointerDown(diagram(), tap);
    fireEvent.pointerLeave(diagram(), tap);
    expect(save().disabled).toBe(true);
    fireEvent.click(moveEnd());
    // jsdom does not register an active device for dispatched pointer events.
    vi.spyOn(diagram(), "setPointerCapture").mockImplementation(() => undefined);
    const marker = screen.getByTestId("map-hub-rumuokoro");
    fireEvent.pointerDown(marker, tap);
    fireEvent.pointerMove(diagram(), { ...tap, clientX: 670 });
    fireEvent.pointerCancel(diagram(), tap);
    expect(moveEnd().getAttribute("aria-pressed")).toBe("false");
    expect(save().disabled).toBe(true);
    tapRoute();
    fireEvent.pointerDown(marker, tap);
    fireEvent.pointerMove(diagram(), { ...tap, clientX: 655 });
    fireEvent.pointerUp(diagram(), { ...tap, clientX: 655 });
    fireEvent.click(screen.getByText("Undo"));
    fireEvent.click(save());
    await screen.findByText("Edit Route");
    expect(submit.mock.calls[0]![0].isDestinationEdited).toBe(false);
    expect(submit.mock.calls[0]![0].waypoints).toHaveLength(1);
  });
});

function open(initial: ItineraryResult = trip, isOnline = true) {
  const submit = vi.fn<(payload: TracedRouteSavePayload) => Promise<void>>().mockResolvedValue(undefined);
  const view = (activeItinerary: ItineraryResult | null, online: boolean) => (
    <TransitMap packs={BUNDLED_CITY_PACKS} activeItinerary={activeItinerary} isOnline={online} onSaveTracedRoute={submit} />
  );
  const { rerender } = render(view(initial, isOnline));
  const change = (next: ItineraryResult | null, online: boolean) => rerender(view(next, online));
  vi.spyOn(diagram(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1024, 768));
  fireEvent.click(toggle());
  return { submit, change };
}

function tapRoute(clientX = tap.clientX) {
  fireEvent.pointerDown(diagram(), { ...tap, clientX });
  fireEvent.pointerUp(diagram(), { ...tap, clientX });
}
