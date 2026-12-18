import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as geocoder from "../src/api/geocoder";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import { loadLastRoute, saveLastRoute } from "../src/storage/route_selection";
import { useRouteSearch } from "../src/useRouteSearch";

const stops = BUNDLED_CITY_PACKS.flatMap((pack) => pack.stops);
const custom = { label: "Unlisted market", latitude: 4.92, longitude: 6.91, nearestStopSlug: "choba-uniport" };
const lagos = ["Oshodi Transport Interchange", "Ajah Roundabout (Lagos)"] as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.localStorage.clear();
});

describe("route selection", () => {
  it("retains custom coordinates through swap, map picks, and persisted state", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { result: search } = renderHook(() => useRouteSearch(BUNDLED_CITY_PACKS, stops));
    act(() => search.current.changeOrigin(custom.label, custom));
    expect(search.current.itinerary?.strategyLabel).toBe("Estimated route");
    act(() => search.current.swap());
    expect(search.current.itinerary?.legs.at(-1)?.destinationName).toBe(custom.label);
    act(() => search.current.changeOrigin("Rumuokoro Junction", null, true));
    expect(loadLastRoute()).toEqual(search.current.route);
    expect(search.current.targets?.prefill.destinationCoords).toEqual([custom.longitude, custom.latitude]);
    expect(search.current.targets?.question).toMatchObject({
      destination_label: custom.label, destination_latitude: custom.latitude, destination_longitude: custom.longitude,
    });
    act(() => search.current.changeDestination(""));
    expect(search.current.route.destinationPin).toBeNull();
    expect(search.current.targets).toBeNull();
    expect(search.current.itinerary).toBeNull();
  });

  it("does not overwrite a new selection when geocoding or a pack refresh finishes late", async () => {
    let completeLookup!: (places: geocoder.MapPlaceSuggestion[]) => void;
    const lookup = vi.spyOn(geocoder, "searchNearbyMapPlaces").mockImplementation(() =>
      new Promise((resolve) => { completeLookup = resolve; }),
    );
    const { result: search, rerender } = renderHook(
      (packs) => useRouteSearch(packs, stops), { initialProps: BUNDLED_CITY_PACKS },
    );
    act(() => search.current.changeOrigin(custom.label));
    let earlier!: Promise<void>;
    act(() => { earlier = search.current.search(); });
    expect(search.current.searchStatus).toBe("searching");
    act(() => search.current.applyQuickRoute(...lagos));
    expect(lookup.mock.calls[0]?.[2]?.aborted).toBe(true);
    await act(async () => { completeLookup([]); await earlier; });
    rerender([...BUNDLED_CITY_PACKS]);
    await waitFor(() => expect(search.current.targets?.question?.origin_label).toBe(lagos[0]));
    expect(search.current.targets?.prefill.destination).toBe(lagos[1]);
    expect(loadLastRoute().originQuery).toBe(lagos[0]);
    act(() => search.current.changeOrigin("UniPort"));
    rerender([...BUNDLED_CITY_PACKS]);
    expect(search.current.searchStatus).toBe("editing");
    expect(search.current.targets).toBeNull();
  });

  it("routes from Agbama's own stop to Low Cost without a detour via a saved hub", async () => {
    const origin = "Agbama Housing Estate 1st Transformer";
    const start = [7.4997195, 5.4991309];
    const end = [7.4821, 5.534458];
    const road = [start, [7.488493, 5.507493], end];
    const request = vi.fn(async (url: string, _options: RequestInit) => {
      if (url.endsWith("/trace-preview")) {
        return Response.json({ coordinates: road, snapped_to_roads: true });
      }
      if (url.includes("/places/search?")) return Response.json({ places: [{
        id: "agbama", name: origin, aliases: [], kind: "landmark", state: "abia", locality: "Umuahia",
        longitude: start[0], latitude: start[1], address: "", source: "community", attribution: "Wayfare community",
      }] });
      return Response.json({ features: [] });
    });
    vi.stubGlobal("fetch", request);
    const { result } = renderHook(() => useRouteSearch(BUNDLED_CITY_PACKS, stops));
    act(() => result.current.changeOrigin(origin));
    act(() => result.current.changeDestination("Low Cost Housing Estate"));
    await act(() => result.current.search());
    await waitFor(() => expect(result.current.itinerary?.legs[0]?.hasRoadPreview).toBe(true));
    expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)).waypoints).toEqual([start, end]);
    expect(result.current.itinerary).toMatchObject({
      strategyLabel: "Estimated route", legs: [{ coordinates: road, corridorSlug: null, vehicleModes: [] }],
    });
    expect(result.current.targets?.prefill.originCoords).toEqual(start);
  });

  it("keeps the off-road start through a pack refresh and reuses its hint on Show Route", async () => {
    vi.useFakeTimers();
    const pin = { label: "Test pin", longitude: 6.972364, latitude: 5.412527, nearestStopSlug: "" };
    const pins = [[pin.longitude, pin.latitude], [3.565154, 6.469806]];
    saveLastRoute({ originQuery: pin.label, originPin: pin, destinationQuery: lagos[1], destinationPin: null });
    let finish!: (response: Response) => void;
    const request = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", request);
    const { result, rerender } = renderHook((packs) => useRouteSearch(packs, stops), { initialProps: BUNDLED_CITY_PACKS });
    expect(result.current.itinerary?.legs[0]?.coordinates).toEqual(pins);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(request).toHaveBeenCalledTimes(1);
    rerender([...BUNDLED_CITY_PACKS]);
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(false);
    await act(async () => finish(Response.json({
      snapped_to_roads: false, coordinates: pins, failure_reason: "no_segment", unmatched_waypoint: 0,
    })));
    expect(result.current.searchHint).toContain("25 m of your starting pin");
    await act(() => result.current.search());
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.searchHint).toContain("nearby road or entrance on Street Map");
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.current.targets?.prefill.originCoords).toEqual(pins[0]);
    expect(result.current.itinerary?.legs[0]?.hasRoadPreview).toBe(false);
    expect(loadLastRoute().originPin).toEqual(pin);
    act(() => result.current.swap());
    expect(result.current.searchHint).toBeUndefined();
    request.mockResolvedValueOnce(Response.json({
      snapped_to_roads: false, coordinates: [...pins].reverse(), failure_reason: "no_segment", unmatched_waypoint: 1,
    }));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.searchHint).toContain("your destination pin");
    expect(request).toHaveBeenCalledTimes(2);
    act(() => result.current.changeDestination("New place"));
    expect(result.current.searchHint).toBeUndefined();
  });

  it("retries a temporary failure on Show Route and clears the warning on success", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", request);
    const { result } = renderHook(() => useRouteSearch(BUNDLED_CITY_PACKS, stops));
    act(() => result.current.changeOrigin(custom.label, custom));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.searchHint).toContain("Try Show Route again");
    const [start, end] = JSON.parse(request.mock.calls[0]?.[1].body).waypoints;
    const coordinates = [start, [6.996, 4.856], end];
    request.mockResolvedValueOnce(Response.json({ snapped_to_roads: true, coordinates }));
    await act(() => result.current.search());
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(request).toHaveBeenCalledTimes(2);
    expect(result.current.searchHint).toBeUndefined();
    expect(result.current.itinerary?.legs[0]?.coordinates).toEqual(coordinates);
  });

  it.each([true, false])("ignores a late preview after changing routes (snapped: %s)", async (snapped) => {
    vi.useFakeTimers();
    const pin = { ...custom, longitude: snapped ? 6.93 : 6.94 };
    let finish!: (response: Response) => void;
    const request = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", request);
    const { result } = renderHook(() => useRouteSearch(BUNDLED_CITY_PACKS, stops));
    act(() => result.current.changeOrigin(pin.label, pin));
    await act(() => vi.advanceTimersByTimeAsync(200));
    const earlier = JSON.parse(String(request.mock.calls[0]?.[1].body)).waypoints;
    act(() => result.current.applyQuickRoute(...lagos));
    await act(async () => finish(Response.json({
      coordinates: earlier, snapped_to_roads: snapped, failure_reason: snapped ? undefined : "no_route",
    })));
    expect(result.current.searchHint).toBeUndefined();
    expect(result.current.itinerary?.legs[0]?.originName).toBe(lagos[0]);
    expect(result.current.targets?.prefill.destination).toBe(lagos[1]);
  });

  it("allows adding an unknown route but cannot manufacture coordinates to ask riders", async () => {
    vi.spyOn(geocoder, "searchNearbyMapPlaces").mockResolvedValue([]);
    const { result: search } = renderHook(() => useRouteSearch(BUNDLED_CITY_PACKS, stops));
    act(() => search.current.changeDestination("UnlistedXYZq987"));
    await act(() => search.current.search());
    expect(search.current.searchStatus).toBe("complete");
    expect(search.current.targets?.question).toBeNull();
    expect(search.current.targets?.prefill.destinationCoords).toBeNull();
  });

  it("times out stalled geocoding instead of starting a second provider after cancellation", async () => {
    vi.useFakeTimers();
    const request = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_, reject) => {
      options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", request);
    const timeout = expect(geocoder.searchNearbyMapPlaces(custom.label, stops)).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersToNextTimerAsync();
    await timeout;
    expect(request).toHaveBeenCalledTimes(1);
  });
});
