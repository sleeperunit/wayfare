import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as geocoder from "../src/api/geocoder";
import { AskTfareView } from "../src/components/AskTfareView";
import type { ItineraryResult, LiveQuestionState, RouteLegOption, StopZoneItem } from "../src/types";

const park: StopZoneItem = {
  slug: "rumuokoro",
  name: "Rumuokoro Junction",
  zone_name: "Port Harcourt",
  boarding_hint: "Board at the park",
  aliases: ["Okoro"],
  latitude: 4.87,
  longitude: 7.0,
};
const ride: RouteLegOption = {
  legKind: "transit",
  originName: "UniPort",
  destinationName: park.name,
  originSlug: "choba-uniport",
  destinationSlug: park.slug,
  corridorSlug: "ph-choba-rumuokoro",
  calloutLabel: "  Rumuokoro  ",
  vehicleModes: ["bus", "keke"],
  fareMin: 250,
  fareMax: 350,
  estimatedMinutes: 23,
  boardingHint: "Board by the gate",
  coordinates: [],
};
const walk: RouteLegOption = {
  ...ride,
  legKind: "walk_transfer",
  originSlug: park.slug,
  originName: park.name,
  destinationSlug: "park-entrance",
  destinationName: "Park entrance",
  corridorSlug: null,
  calloutLabel: "",
  vehicleModes: ["walk"],
  fareMin: 0,
  fareMax: 0,
  estimatedMinutes: 5,
  boardingHint: "Walk to the entrance",
};
const priced: ItineraryResult = {
  strategyLabel: "Direct",
  totalFareMin: ride.fareMin,
  totalFareMax: ride.fareMax,
  totalMinutes: ride.estimatedMinutes,
  transferCount: 0,
  legs: [ride],
};
const unpriced: ItineraryResult = {
  ...priced,
  totalFareMin: 0,
  totalFareMax: 0,
  hasUnpricedLegs: true,
  legs: [{ ...ride, fareMin: 0, fareMax: 0, calloutLabel: "" }],
};
const walkingOnly: ItineraryResult = {
  ...unpriced,
  strategyLabel: "Estimated route",
  totalMinutes: walk.estimatedMinutes,
  hasUnpricedLegs: false,
  legs: [walk],
};
const connection: ItineraryResult = {
  ...priced,
  strategyLabel: "Connecting route",
  transferCount: 1,
  totalMinutes: 47,
  hasUnpricedLegs: true,
  legs: [ride, walk, {
    ...ride,
    originSlug: walk.destinationSlug,
    originName: walk.destinationName,
    destinationSlug: "mile-1",
    destinationName: "Mile 1",
    estimatedMinutes: 19,
    fareMin: 0,
    fareMax: 0,
    calloutLabel: "",
    boardingHint: park.boarding_hint,
  }],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("single route search", () => {
  it("hides stale routes and empty results until completion and prevents repeat submission", () => {
    const props = viewProps();
    const { rerender } = render(<AskTfareView {...props} searchStatus="editing" />);
    const showRoute = screen.getByRole("button", { name: "Show Route" });
    expectNoRouteActions();
    fireEvent.click(showRoute);
    expect(props.onSearch).toHaveBeenCalledTimes(1);

    rerender(<AskTfareView {...props} searchStatus="searching" />);
    expectNoRouteActions();
    expect(showRoute.hasAttribute("disabled")).toBe(true);
    fireEvent.click(showRoute);
    expect(props.onSearch).toHaveBeenCalledTimes(1);
    rerender(<AskTfareView {...props} searchStatus="searching" itinerary={null} />);
    expectNoRouteActions();
    rerender(<AskTfareView {...props} searchStatus="editing" itinerary={null} />);
    expectNoRouteActions();
  });

  it.each([
    { itinerary: priced, label: "Update Fare" },
    { itinerary: unpriced, label: "Set Fare" },
    { itinerary: connection, label: "Set Fare" },
    { itinerary: null, label: "Add Route & Fare" },
  ])("offers one $label and one Ask People action without passing labels or events", ({ itinerary, label }) => {
    const props = viewProps();
    render(<AskTfareView {...props} itinerary={itinerary} />);
    const actions = within(screen.getByTestId("itinerary-results"));
    expect(actions.getAllByRole("button")).toHaveLength(2);
    expect(screen.getByTestId("set-route-fare-btn")).toBe(actions.getByRole("button", { name: label }));
    const ask = actions.getByRole("button", { name: "Ask People" });
    expect(screen.getByTestId("ask-nearby-btn")).toBe(ask);
    fireEvent.click(screen.getByTestId("set-route-fare-btn"));
    fireEvent.click(ask);
    expect(props.onOpenShareFare.mock.calls).toEqual([[]]);
    expect(props.onAskCommutersNearby.mock.calls).toEqual([[]]);
  });

  it("explains unresolved endpoints and disables only asking while offline or busy", () => {
    const props = viewProps();
    const { rerender } = render(<AskTfareView {...props} itinerary={null} canAsk={false} />);
    const hint = screen.getByText(/select both stops or map places/i);
    const ask = screen.getByTestId("ask-nearby-btn");
    expect(ask.getAttribute("aria-describedby")).toBe(hint.id);
    expect(ask.hasAttribute("disabled")).toBe(true);
    fireEvent.click(ask);
    fireEvent.click(screen.getByTestId("set-route-fare-btn"));
    expect(props.onOpenShareFare).toHaveBeenCalledTimes(1);

    rerender(<AskTfareView {...props} isOnline={false} />);
    expect(screen.queryByText(/select both stops/i)).toBeNull();
    expect(screen.getByTestId("ask-nearby-btn").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("ask-nearby-btn"));
    rerender(<AskTfareView {...props} isAskingLive />);
    expect(screen.getByTestId("ask-nearby-btn").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("ask-nearby-btn"));
    expect(props.onAskCommutersNearby).not.toHaveBeenCalled();
  });

  it("distinguishes an unpriced service from an empty search and shows the supplied label", () => {
    const props = viewProps();
    const { rerender } = render(<AskTfareView {...props} itinerary={unpriced} />);
    expect(screen.getByText("Direct")).toBeTruthy();
    expect(screen.getByText("No fare set yet")).toBeTruthy();
    expect(screen.queryByTestId("driver-callout-badge")).toBeNull();
    rerender(<AskTfareView {...props} itinerary={null} />);
    expect(screen.queryByTestId("itinerary-card")).toBeNull();
    expect(screen.getByText(/No saved route/)).toBeTruthy();
  });

  it("marks estimated service and prices as unconfirmed, retaining the driver callout", () => {
    const estimated = { ...priced, strategyLabel: "Estimated route" };
    render(<AskTfareView {...viewProps()} itinerary={estimated} />);
    const card = screen.getByTestId("itinerary-card");
    expect(card.textContent).toContain("Estimated route");
    expect(card.textContent).toContain("Service is not confirmed");
    expect(card.textContent).toContain("Estimated fare ₦250 – ₦350");
    expect(card.textContent).not.toMatch(/reported/i);
    expect(screen.getByTestId("driver-callout-badge").textContent).toBe("Tell driver: “Rumuokoro”");
  });

  it("preserves changes, walking transfers, driver directions and partial fares", () => {
    render(<AskTfareView {...viewProps()} itinerary={connection} />);
    const card = screen.getByTestId("itinerary-card");
    expect(card.textContent).toContain("Connecting route");
    expect(card.textContent).toContain("47 min · 1 change");
    expect(card.textContent).toContain("₦250+");
    expect(card.textContent).toContain("Part of this trip has no fare yet");
    const steps = within(card).getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(screen.getByTestId("driver-callout-badge").textContent).toContain("Rumuokoro");
    expect(steps[0]?.textContent).toContain("₦250 – ₦350");
    expect(steps[1]?.textContent).toContain("Walk 5 min");
    expect(steps[1]?.textContent).not.toMatch(/fare|₦/i);
    expect(steps[2]?.textContent).toContain("No fare set");
    expect(steps[2]?.textContent).toContain(park.boarding_hint);
  });

  it("never prompts for a fare on a walking-only route", () => {
    render(<AskTfareView {...viewProps()} itinerary={walkingOnly} canAsk={false} />);
    const card = screen.getByTestId("itinerary-card");
    expect(card.textContent).toContain(walk.boardingHint);
    expect(card.textContent).not.toMatch(/fare|₦|ask people|driver/i);
    expect(screen.queryByTestId("set-route-fare-btn")).toBeNull();
    expect(screen.queryByTestId("ask-nearby-btn")).toBeNull();
  });

  it("keeps a restored live question independent of the current search", () => {
    const props = viewProps();
    const liveQuestion: LiveQuestionState = {
      question_id: "commuter-question", pack_id: "ng-rivers-ph", status: "open",
      origin_label: ride.originName, destination_label: ride.destinationName,
      dispatched_count: 1, received_response_count: 0, analysis: null,
      expires_at: "2026-12-31T12:00:00Z",
    };
    const { rerender } = render(
      <AskTfareView {...props} liveQuestion={liveQuestion} searchStatus="editing" />,
    );
    fireEvent.click(screen.getByTestId("live-question-add-fare-btn"));
    expect(props.onAnswerLiveQuestion).toHaveBeenCalledWith(liveQuestion);
    expectNoRouteActions();
    rerender(<AskTfareView {...props} isOwnLiveQuestion liveQuestion={liveQuestion} />);
    expect(screen.queryByTestId("live-question-add-fare-btn")).toBeNull();
    fireEvent.click(screen.getByText("Refresh"));
    fireEvent.click(screen.getByTestId("dismiss-live-question-btn"));
    expect(props.onRefreshQuestion).toHaveBeenCalledTimes(1);
    expect(props.onDismissQuestion).toHaveBeenCalledTimes(1);
  });
});

describe("route endpoints", () => {
  it("keeps keyboard focus and the highlighted stop when a map place is inserted above it", async () => {
    vi.useFakeTimers();
    const props = viewProps();
    vi.spyOn(geocoder, "searchNearbyMapPlaces").mockResolvedValue([mapPlace("Rumuokoro Market")]);
    render(<AskTfareView {...props} originQuery="Rumu" />);
    const input = screen.getByRole("combobox", { name: "From" });
    act(() => input.focus());
    expect(input.getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    const stop = screen.getByRole("option", { selected: true });
    expect(stop.tabIndex).toBe(-1);
    expect(stop.getAttribute("data-active")).toBe("true");
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.getAllByRole("option")[1]).toBe(stop);
    expect(input.getAttribute("aria-activedescendant")).toBe(stop.id);
    expect(document.activeElement).toBe(input);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    expect(props.onOriginChange.mock.calls).toEqual([[park.name, null]]);
    expect(props.onSearch).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
  });

  it("never accepts the previous query or endpoint's highlight while waiting or empty", async () => {
    vi.useFakeTimers();
    const props = viewProps();
    vi.spyOn(geocoder, "searchNearbyMapPlaces").mockResolvedValue([]);
    const { rerender } = render(<AskTfareView {...props} originQuery="Rumu" />);
    const from = screen.getByRole("combobox", { name: "From" });
    const to = screen.getByRole("combobox", { name: "To" });
    fireEvent.focus(from);
    fireEvent.keyDown(from, { key: "ArrowDown" });
    fireEvent.focus(to);
    expect(from.getAttribute("aria-expanded")).toBe("false");
    expect(to.hasAttribute("aria-activedescendant")).toBe(false);
    fireEvent.keyDown(to, { key: "ArrowUp" });
    rerender(<AskTfareView {...props} destinationQuery="Unknown" />);
    expect(to.hasAttribute("aria-activedescendant")).toBe(false);
    expect(fireEvent.keyDown(to, { key: "Enter" })).toBe(false);
    await advanceLookup();
    expect(screen.getByText(/No places found/)).toBeTruthy();
    expect(fireEvent.keyDown(to, { key: "Enter" })).toBe(false);
    expect(props.onDestinationChange).not.toHaveBeenCalled();
    expect(props.onSearch).not.toHaveBeenCalled();
  });

  it("clears pins on text and stop edits and keeps swap separate from quick routes", () => {
    const props = viewProps();
    render(<AskTfareView {...props} searchStatus="editing" destinationQuery="Okoro" isOnline={false} />);
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "Choba" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "Rumu" } });
    expect(props.onOriginChange).toHaveBeenCalledWith("Choba", null);
    expect(props.onDestinationChange).toHaveBeenCalledWith("Rumu", null);
    fireEvent.click(screen.getByRole("option", { name: /Rumuokoro Junction/ }));
    expect(props.onDestinationChange).toHaveBeenLastCalledWith(park.name, null);
    fireEvent.click(screen.getByTestId("swap-route-btn"));
    expect(props.onSwap.mock.calls).toEqual([[]]);
    expect(props.onApplyQuickRoute).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "PH: Rumuokoro to Waterlines" }));
    expect(props.onApplyQuickRoute).toHaveBeenCalledWith(park.name, "Waterlines Junction");
  });

  it("shows online places alongside an exact stop and multiple local results", async () => {
    vi.useFakeTimers();
    const stops = [park, ...["East", "West", "North"].map((area) => ({
      ...park, slug: `park-${area}`, name: `${park.name} ${area}`,
    }))];
    vi.spyOn(geocoder, "searchNearbyMapPlaces").mockResolvedValue([mapPlace("Rumuokoro Junction Market")]);
    render(<AskTfareView {...viewProps()} stops={stops} originQuery={park.name} />);
    fireEvent.focus(screen.getByLabelText("From"));
    await advanceLookup();
    expect(screen.getAllByRole("option")).toHaveLength(5);
    expect(screen.getByRole("option", { name: /Junction Market Port Harcourt/ })).toBeTruthy();
  });

  it("keeps the saved stop and a distant namesake, but not a duplicate at the same junction", async () => {
    vi.useFakeTimers();
    const props = viewProps();
    vi.spyOn(geocoder, "searchNearbyMapPlaces").mockResolvedValue([
      mapPlace(park.name), { ...mapPlace(park.name), id: "other", longitude: 7.38, areaHint: "Aba, Abia", nearestStop: null },
    ]);
    render(<AskTfareView {...props} originQuery={park.name} />);
    fireEvent.focus(screen.getByLabelText("From"));
    await advanceLookup();
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("option", { name: /Aba, Abia/ }));
    expect(props.onOriginChange).toHaveBeenCalledWith(park.name, expect.objectContaining({ longitude: 7.38, nearestStopSlug: "" }));
  });

  it("clears map matches during debounce and ignores a late response after a newer selection", async () => {
    vi.useFakeTimers();
    const props = { ...viewProps(), searchStatus: "editing" as const };
    const previous = pendingLookup();
    const lookup = vi.spyOn(geocoder, "searchNearbyMapPlaces")
      .mockResolvedValueOnce([mapPlace("Old market")])
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce([mapPlace("New market")]);
    const { rerender } = render(<AskTfareView {...props} originQuery="Old" />);
    fireEvent.focus(screen.getByLabelText("From"));
    await advanceLookup();
    expect(screen.getByText("Old market")).toBeTruthy();

    rerender(<AskTfareView {...props} originQuery="Other" />);
    expect(screen.queryByText("Old market")).toBeNull();
    expect(screen.getByText(/Checking map/)).toBeTruthy();
    await advanceLookup();
    rerender(<AskTfareView {...props} originQuery="New" />);
    expect(lookup.mock.calls[1]?.[2]?.aborted).toBe(true);
    await advanceLookup();
    await act(async () => previous.resolve([mapPlace("Other market")]));
    expect(screen.queryByText("Other market")).toBeNull();
    fireEvent.click(screen.getByText("New market"));
    expect(props.onOriginChange).toHaveBeenCalledWith("New market", {
      label: "New market", latitude: park.latitude, longitude: park.longitude, nearestStopSlug: park.slug,
    });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

function viewProps() {
  return {
    stops: [park],
    originQuery: ride.originName,
    destinationQuery: ride.destinationName,
    onOriginChange: vi.fn(),
    onDestinationChange: vi.fn(),
    onSearch: vi.fn(),
    onSwap: vi.fn(),
    onApplyQuickRoute: vi.fn(),
    onOpenShareFare: vi.fn(),
    itinerary: priced,
    searchStatus: "complete",
    canAsk: true,
    currencySymbol: "₦",
    isOnline: true,
    liveQuestion: null,
    isAskingLive: false,
    onAskCommutersNearby: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    onRefreshQuestion: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    onAnswerLiveQuestion: vi.fn(),
    onDismissQuestion: vi.fn(),
  } satisfies ComponentProps<typeof AskTfareView>;
}

function expectNoRouteActions(): void {
  expect(screen.queryByTestId("itinerary-card")).toBeNull();
  expect(screen.queryByText(/No saved route/)).toBeNull();
  expect(screen.queryByTestId("set-route-fare-btn")).toBeNull();
  expect(screen.queryByTestId("ask-nearby-btn")).toBeNull();
}

function mapPlace(label: string): geocoder.MapPlaceSuggestion {
  return {
    id: label, label, areaHint: park.zone_name, latitude: park.latitude, longitude: park.longitude,
    nearestStop: park, attribution: "Wayfare community",
  };
}

function pendingLookup() {
  let resolve!: (places: geocoder.MapPlaceSuggestion[]) => void;
  const promise = new Promise<geocoder.MapPlaceSuggestion[]>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function advanceLookup(): Promise<void> {
  await act(async () => { await vi.advanceTimersToNextTimerAsync(); });
}
