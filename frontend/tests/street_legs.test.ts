import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isDirectedRoad, snapWaypointsToStreets } from "../src/api/road_snapper";
import { useStreetLegs } from "../src/components/useStreetLegs";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";

const start = [7.491887, 5.517297] as const;
const end = [7.493593, 5.524044] as const;
const midpoint = [7.492, 5.522] as const;

afterEach(() => vi.unstubAllGlobals());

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
    expect((await snapWaypointsToStreets([start, end])).didSnap).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await snapWaypointsToStreets([end, start])).didSnap).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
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
