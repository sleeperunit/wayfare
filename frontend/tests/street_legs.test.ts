import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isDirectedRoad, snapWaypointsToStreets } from "../src/api/road_snapper";
import { useStreetLegs } from "../src/components/useStreetLegs";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";

const start = [7.491887, 5.517297] as const;
const end = [7.493593, 5.524044] as const;
const midpoint = [7.492, 5.522] as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("street previews", () => {
  it("rejects reversed, displaced, malformed, and out-of-order directions", () => {
    expect(isDirectedRoad([end, start], [start, end])).toBe(false);
    expect(isDirectedRoad([[7.5, 5.52], end], [start, end])).toBe(false);
    expect(isDirectedRoad([start, [NaN, 5.52], end], [start, end])).toBe(false);
    const another = [7.492, 5.52] as const;
    expect(isDirectedRoad([start, another, midpoint, end], [start, midpoint, another, end])).toBe(false);
    expect(isDirectedRoad([start, midpoint, end], [start, midpoint, end])).toBe(true);
  });

  it("requests the inferred return in its own direction and never overwrites the saved graph", async () => {
    const [trip] = findOfflineItineraries(BUNDLED_CITY_PACKS, "FMC Umuahia", "Isi Gate");
    const request = vi.fn(async (_url: string, _options: RequestInit) => Response.json({
      snapped_to_roads: true, coordinates: [start, midpoint, end],
    }));
    vi.stubGlobal("fetch", request);
    const { result } = renderHook(() => useStreetLegs(trip!, true));
    await waitFor(() => expect(result.current[0]?.hasRoadPreview).toBe(true));
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).waypoints).toEqual([start, end]);
    expect(trip?.legs[0]?.coordinates).toEqual([start, end]);
    expect(result.current[0]?.coordinates).toEqual([start, midpoint, end]);
    expect((await snapWaypointsToStreets([start, end], undefined, "display")).didSnap).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await snapWaypointsToStreets([end, start], undefined, "display")).didSnap).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("shares a directed preview without sharing cancellation or rounding a caller's pins", async () => {
    vi.useFakeTimers();
    const pins = [[7.4997195, 5.4991309], [7.4821, 5.534458]] as const;
    const rounded = [[7.49972, 5.499131], pins[1]] as const;
    let finish!: (response: Response) => void;
    const request = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", request);
    const controller = new AbortController();
    const first = snapWaypointsToStreets(rounded, controller.signal);
    const second = snapWaypointsToStreets(pins, new AbortController().signal);
    controller.abort();
    expect(await first).toEqual({ coordinates: rounded, didSnap: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(false);
    finish(Response.json({ snapped_to_roads: true, coordinates: [rounded[0], midpoint, rounded[1]] }));
    expect(await second).toEqual({ coordinates: [pins[0], midpoint, pins[1]], didSnap: true });
    expect((await snapWaypointsToStreets(rounded)).coordinates[0]).toEqual(rounded[0]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("releases an abandoned request and never caches its late response", async () => {
    vi.useFakeTimers();
    const pins = [midpoint, end];
    let finish!: (response: Response) => void;
    const request = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", request);
    const controller = new AbortController();
    const abandoned = snapWaypointsToStreets(pins, controller.signal);
    controller.abort();
    expect(await abandoned).toEqual({ coordinates: pins, didSnap: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    finish(Response.json({ coordinates: pins, snapped_to_roads: false, failure_reason: "no_route" }));
    await vi.advanceTimersByTimeAsync(1);
    request.mockResolvedValueOnce(Response.json({ coordinates: pins, snapped_to_roads: true }));
    expect((await snapWaypointsToStreets(pins)).didSnap).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(["no_segment", "no_route"])("rechecks a confirmed %s after 30 seconds", async (reason) => {
    vi.useFakeTimers();
    const pins = reason === "no_segment" ? [start, midpoint] : [midpoint, start];
    const request = vi.fn(async () => Response.json({
      snapped_to_roads: false, coordinates: pins, failure_reason: reason, unmatched_waypoint: 3,
    }));
    vi.stubGlobal("fetch", request);
    const miss = { didSnap: false, coordinates: pins, failureReason: reason };
    expect(await snapWaypointsToStreets(pins)).toEqual(miss);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(await snapWaypointsToStreets(pins)).toEqual(miss);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    request.mockResolvedValueOnce(Response.json({ snapped_to_roads: true, coordinates: pins }));
    expect((await snapWaypointsToStreets(pins)).didSnap).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retries transient and malformed results without contacting the static provider", async () => {
    const pins = [start, midpoint, end];
    const request = vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ snapped_to_roads: false, coordinates: pins }))
      .mockResolvedValueOnce(Response.json({ snapped_to_roads: true, coordinates: [start, end] }))
      .mockResolvedValueOnce(Response.json({ snapped_to_roads: true, coordinates: pins }));
    vi.stubGlobal("fetch", request);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(await snapWaypointsToStreets(pins)).toEqual({ didSnap: false, coordinates: pins });
    }
    expect((await snapWaypointsToStreets(pins)).didSnap).toBe(true);
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls.every(([url]) => url.endsWith("/trace-preview"))).toBe(true);
  });

  it("recognizes the unmatched pin on a static deployment only after an API 404", async () => {
    const pins = [end, midpoint];
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({
        code: "NoSegment", message: "Could not find a matching segment for coordinate 1",
      }, { status: 400 }));
    vi.stubGlobal("fetch", request);
    expect(await snapWaypointsToStreets(pins)).toEqual({
      didSnap: false, coordinates: pins, failureReason: "no_segment", unmatchedWaypoint: 1,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0]).toContain("radiuses=25;25");
  });

  it("keeps community traces off the road router even when they only have two points", () => {
    const packs = BUNDLED_CITY_PACKS.map((pack) => ({
      ...pack, corridors: pack.corridors.map((corridor) => ({ ...corridor, verification_status: "community_traced" })),
    }));
    const [route] = findOfflineItineraries(packs, "Isi Gate", "FMC Umuahia");
    expect(route?.legs[0]?.corridorSlug).toBe("um-isigate-fmc");
    expect(route?.legs[0]?.roadWaypoints).toBeUndefined();
  });
});
