import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as geocoder from "../src/api/geocoder";
import { WebDeviceBridge } from "../src/bridge/web_device_bridge";
import { AssistiveOrb } from "../src/components/AssistiveOrb";
import type { StopZoneItem } from "../src/types";

const park: StopZoneItem = {
  slug: "campus", name: "Campus Park", latitude: 4.87, longitude: 7.01,
  zone_name: "Port Harcourt", aliases: [], boarding_hint: "At the gate",
};
const gate: geocoder.MapPlaceSuggestion = {
  id: "campus gate", label: "Campus Gate", areaHint: "Choba", latitude: 4.90, longitude: 6.92,
  nearestStop: park, attribution: "Wayfare community",
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(geocoder, "searchNearbyMapPlaces").mockResolvedValue([gate]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("fare place suggestions", () => {
  it("dismisses only the open list, respects composition and reopens with the arrows", () => {
    const { from, dialog, onSubmitTrip, parentKey } = renderFare();
    act(() => from.focus());
    expect(from.getAttribute("aria-controls")).toBe(screen.getByRole("listbox", { name: "From suggestions" }).id);
    expect(fireEvent.keyDown(from, { key: "ArrowDown", isComposing: true })).toBe(true);
    expect(from.hasAttribute("aria-activedescendant")).toBe(false);
    parentKey.mockClear();
    expect(fireEvent.keyDown(from, { key: "Escape" })).toBe(false);
    expect(from.getAttribute("aria-expanded")).toBe("false");
    expect(from.hasAttribute("aria-controls")).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(from);
    expect(fireEvent.keyDown(from, { key: "ArrowUp" })).toBe(false);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain(park.name);
    expect(fireEvent.keyDown(from, { key: "Escape" })).toBe(false);
    expect(parentKey).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(from, { key: "Escape" })).toBe(true);
    expect(parentKey).toHaveBeenCalledTimes(1);
    expect(onSubmitTrip).not.toHaveBeenCalled();
  });

  it("picks in displayed order and only submits the stop and map coordinates on explicit save", async () => {
    const { from, to, onSubmitTrip } = renderFare();
    act(() => from.focus());
    fireEvent.keyDown(from, { key: "ArrowDown" });
    expect(fireEvent.keyDown(from, { key: "Enter" })).toBe(false);
    expect(from.value).toBe(park.name);
    act(() => to.focus());
    fireEvent.change(to, { target: { value: "Camp" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(to.getAttribute("aria-controls")).toBe(screen.getByRole("listbox", { name: "To suggestions" }).id);
    const map = screen.getByRole("option", { name: "Campus Gate Choba" });
    expect(screen.getAllByRole("option")[0]).toBe(map);
    fireEvent.keyDown(to, { key: "ArrowUp" });
    expect(screen.getByRole("option", { selected: true }).textContent).toContain(park.name);
    fireEvent.keyDown(to, { key: "ArrowUp" });
    expect(to.getAttribute("aria-activedescendant")).toBe(map.id);
    expect(fireEvent.keyDown(to, { key: "Enter" })).toBe(false);
    expect(to.value).toBe(gate.label);
    expect(onSubmitTrip).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "500" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save Route & Fare" })); });
    expect(onSubmitTrip).toHaveBeenCalledWith(expect.objectContaining({
      origin_label: park.name, origin_longitude: park.longitude, origin_latitude: park.latitude,
      destination_label: gate.label, destination_longitude: gate.longitude, destination_latitude: gate.latitude,
    }));
  });

  it("drops a removed partial result instead of selecting its replacement on Enter", async () => {
    let finish!: (places: geocoder.MapPlaceSuggestion[]) => void;
    vi.mocked(geocoder.searchNearbyMapPlaces).mockImplementationOnce(
      (_query, _stops, _signal, _region, _online, onPartial) => {
        onPartial?.([gate]);
        return new Promise((resolve) => { finish = resolve; });
      },
    );
    const { from } = renderFare();
    act(() => from.focus());
    fireEvent.change(from, { target: { value: "Camp" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.keyDown(from, { key: "ArrowDown" });
    expect(screen.getByRole("option", { selected: true }).textContent).toContain(gate.label);
    await act(async () => finish([{ ...gate, id: "market", label: "Campus Market" }]));
    expect(from.hasAttribute("aria-activedescendant")).toBe(false);
    expect(fireEvent.keyDown(from, { key: "Enter" })).toBe(false);
    expect(from.value).toBe("Camp");
    const replacement = screen.getByRole("option", { name: /Campus Market/ });
    expect(fireEvent.mouseDown(replacement)).toBe(false);
    fireEvent.click(replacement);
    expect(from.value).toBe("Campus Market");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

function renderFare() {
  const bridge = new WebDeviceBridge();
  vi.spyOn(bridge, "startMotionWatch").mockReturnValue(vi.fn());
  const onSubmitTrip = vi.fn().mockResolvedValue(undefined);
  const parentKey = vi.fn();
  render(
    <div onKeyDown={parentKey}>
      <AssistiveOrb bridge={bridge} stops={[park]} isOnline currencySymbol="₦" currencyCode="NGN"
        isMotionPulsePaused onToggleMotionPause={vi.fn()} onSubmitTrip={onSubmitTrip} />
    </div>,
  );
  const dialog = screen.getByRole<HTMLDialogElement>("dialog", { hidden: true });
  dialog.open = true;
  dialog.close = vi.fn();
  const from = screen.getByRole<HTMLInputElement>("combobox", { name: "From" });
  const to = screen.getByRole<HTMLInputElement>("combobox", { name: "To" });
  return { dialog, from, to, onSubmitTrip, parentKey };
}
