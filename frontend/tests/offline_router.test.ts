import { describe, expect, it, vi } from "vitest";
import { snapWaypointsToStreets } from "../src/api/road_snapper";
import { formatDurationMinutes } from "../src/components/Icons";
import {
  findOfflineItineraries,
  haversineDistanceMeters,
  polylineDistanceMeters,
  resolveStopMatches,
  stitchRoadCoordinatesBetweenStops,
} from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";
import { NIGERIA_STATES } from "../src/packs/nigeria_states";

describe("offline_router", () => {
  it("should resolve local Port Harcourt and Umuahia landmark aliases", () => {
    const allStops = BUNDLED_CITY_PACKS.flatMap((pack) => pack.stops);
    expect(resolveStopMatches(allStops, "okoro")[0]?.slug).toBe("rumuokoro");
    expect(resolveStopMatches(allStops, "isigate")[0]?.slug).toBe("isi-gate");
    expect(resolveStopMatches(allStops, "mouau")[0]?.slug).toBe("umudike-mouau");
    expect(resolveStopMatches(allStops, "Umudike (MOUAU Gate)")[0]?.slug).toBe("umudike-mouau");
    expect(resolveStopMatches(allStops, "Choba - UniPort Gate")[0]?.slug).toBe("choba-uniport");
    // Word-boundary disambiguation: "abuja" must not match Port Harcourt UniPort, "mile 1" must not match Lagos Mile 12
    const abujaMatches = resolveStopMatches(allStops, "abuja", 5);
    expect(abujaMatches.every((stop) => stop.slug !== "choba-uniport")).toBe(true);
    const mileOneMatches = resolveStopMatches(allStops, "mile 1", 5);
    expect(mileOneMatches.every((stop) => stop.slug !== "lagos-mile12")).toBe(true);
  });

  it("should format trip durations above 59 minutes into hours and minutes", () => {
    expect(formatDurationMinutes(18)).toBe("18 min");
    expect(formatDurationMinutes(59)).toBe("59 min");
    expect(formatDurationMinutes(60)).toBe("1 hr");
    expect(formatDurationMinutes(84)).toBe("1 hr 24 min");
    expect(formatDurationMinutes(120)).toBe("2 hrs");
    expect(formatDurationMinutes(135)).toBe("2 hrs 15 min");
  });

  it("should return only a single 1-leg Direct itinerary from UniPort to Mile 1", () => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, "uniport", "mile 1");
    expect(options.length).toBe(1);
    const primary = options[0]!;
    expect(primary.strategyLabel).toBe("Direct");
    expect(primary.transferCount).toBe(0);
    expect(primary.legs.length).toBe(1);
    expect(primary.legs[0]?.calloutLabel).toBe("");
    expect(primary.totalFareMin).toBe(0);
    expect(primary.totalFareMax).toBe(0);
    expect(primary.hasUnpricedLegs).toBe(true);
    expect(primary.legs[0]?.originSlug).toBe("choba-uniport");
    expect(primary.legs[0]?.destinationSlug).toBe("mile-1-park");
    expect(primary.legs[0]!.coordinates.length).toBeGreaterThanOrEqual(20);
  });

  it("should route Umuahia World Bank to Umudike as a single 1-leg Direct itinerary", () => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, "world bank", "umudike");
    expect(options.length).toBe(1);
    const first = options[0]!;
    expect(first.strategyLabel).toBe("Direct");
    expect(first.transferCount).toBe(0);
    expect(first.legs.length).toBe(1);
  });

  it("should route intercity trips from Port Harcourt Waterlines to Umuahia Isi Gate without seeded prices", () => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, "waterlines", "isi gate");
    expect(options.length).toBeGreaterThanOrEqual(1);
    const intercity = options[0]!;
    expect(intercity.totalFareMin).toBe(0);
    expect(intercity.totalFareMax).toBe(0);
    expect(intercity.hasUnpricedLegs).toBe(true);
    expect(intercity.legs[0]?.originSlug).toBe("waterlines");
    expect(intercity.legs[intercity.legs.length - 1]?.destinationSlug).toBe("isi-gate");
  });

  it("should cover all 36 Nigerian states plus FCT Abuja with zero seeded prices", () => {
    expect(NIGERIA_STATES.length).toBe(37);
    const allStops = BUNDLED_CITY_PACKS.flatMap((pack) => pack.stops);
    const stopSlugs = new Set(allStops.map((stop) => stop.slug));
    for (const state of NIGERIA_STATES) {
      expect(stopSlugs.has(state.primaryHubSlug), `Missing hub for ${state.label}`).toBe(true);
    }
    for (const pack of BUNDLED_CITY_PACKS) {
      for (const corr of pack.corridors) {
        expect(corr.off_peak_fare_min).toBe(0);
        expect(corr.peak_fare_max).toBe(0);
      }
    }
    const lagosRoute = findOfflineItineraries(BUNDLED_CITY_PACKS, "Oshodi", "Lekki");
    expect(lagosRoute.length).toBeGreaterThanOrEqual(1);
    expect(lagosRoute[0]!.totalFareMax).toBe(0);

    const abujaToKano = findOfflineItineraries(BUNDLED_CITY_PACKS, "Berger Abuja", "Sabon Gari Kano");
    expect(abujaToKano.length).toBeGreaterThanOrEqual(1);
    expect(abujaToKano[0]!.transferCount).toBe(0);
    expect(abujaToKano[0]!.totalFareMax).toBe(0);

    const lagosToPh = findOfflineItineraries(BUNDLED_CITY_PACKS, "Lagos", "Port Harcourt");
    expect(lagosToPh.length).toBeGreaterThanOrEqual(1);
    expect(lagosToPh[0]!.transferCount).toBe(0);
    expect(lagosToPh[0]!.legs[0]?.destinationSlug).toBe("waterlines");
  });

  it("should route intermediate stops and reverse corridors across all hubs without dead ends", () => {
    // Intermediate stop along Isi Gate -> World Bank
    const lowCost = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "Isi Gate Central Hub",
      "Low Cost Housing Estate",
    );
    expect(lowCost.length).toBeGreaterThanOrEqual(1);
    expect(lowCost[0]!.legs[0]?.originSlug).toBe("isi-gate");
    expect(lowCost[0]!.legs[0]?.destinationSlug).toBe("low-cost");

    // Reverse corridor from FMC Umuahia across intercity trunk to Eleme Junction
    const fmcToEleme = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "FMC Umuahia",
      "Eleme Junction",
    );
    expect(fmcToEleme.length).toBeGreaterThanOrEqual(1);
    expect(fmcToEleme[0]!.legs[0]?.originSlug).toBe("fmc-umuahia");
    expect(fmcToEleme[0]!.legs[fmcToEleme[0]!.legs.length - 1]?.destinationSlug).toBe(
      "eleme-junction",
    );

    // Intermediate PH stop GRA Junction to Ada George
    const graToAda = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "GRA Junction",
      "Ada George (Location Junction)",
    );
    expect(graToAda.length).toBeGreaterThanOrEqual(1);
  });

  it("should slice exact multi-vertex road polylines for sub-segments and stitch multi-hop road paths", () => {
    for (const pack of BUNDLED_CITY_PACKS) {
      const stopMap = new Map(pack.stops.map((stop) => [stop.slug, stop]));
      for (const corridor of pack.corridors) {
        expect(corridor.coordinates.length).toBeGreaterThanOrEqual(5);
        const orig = stopMap.get(corridor.origin_slug)!;
        const dest = stopMap.get(corridor.destination_slug)!;
        const crow = haversineDistanceMeters(
          orig.latitude,
          orig.longitude,
          dest.latitude,
          dest.longitude,
        );
        const road = polylineDistanceMeters(corridor.coordinates);
        expect(road / Math.max(1, crow)).toBeLessThanOrEqual(2.3);
      }
    }

    // Optimal single 1-leg Direct routing checks (no secondary Fastest/Cheapest cards)
    const adaToWaterlines = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "Ada George",
      "Waterlines Junction",
    );
    expect(adaToWaterlines.length).toBe(1);
    expect(adaToWaterlines[0]?.strategyLabel).toBe("Direct");
    expect(adaToWaterlines[0]?.transferCount).toBe(0);
    expect(adaToWaterlines[0]?.legs[0]?.destinationSlug).toBe("waterlines");

    const waterlinesToEleme = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "Waterlines Junction",
      "Eleme Junction",
    );
    expect(waterlinesToEleme[0]?.transferCount).toBe(0);
    expect(waterlinesToEleme[0]?.legs[0]?.destinationSlug).toBe("eleme-junction");

    const allStops = BUNDLED_CITY_PACKS.flatMap((pack) => pack.stops);
    const waterlines = allStops.find((stop) => stop.slug === "waterlines")!;
    const garrison = allStops.find((stop) => stop.slug === "garrison")!;
    const subRoute = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "Waterlines Junction",
      "Garrison Junction",
    );
    expect(subRoute.length).toBeGreaterThanOrEqual(1);
    const subLeg = subRoute[0]!.legs[0]!;
    expect(subLeg.coordinates.length).toBeGreaterThanOrEqual(2);
    const firstVertex = subLeg.coordinates[0]!;
    const lastVertex = subLeg.coordinates[subLeg.coordinates.length - 1]!;
    expect(
      haversineDistanceMeters(waterlines.latitude, waterlines.longitude, firstVertex[1], firstVertex[0]),
    ).toBeLessThanOrEqual(25);
    expect(
      haversineDistanceMeters(garrison.latitude, garrison.longitude, lastVertex[1], lastVertex[0]),
    ).toBeLessThanOrEqual(25);

    const stitched = stitchRoadCoordinatesBetweenStops(
      BUNDLED_CITY_PACKS,
      "choba-uniport",
      "waterlines",
    );
    expect(stitched.length).toBeGreaterThanOrEqual(40);
  });

  it("should return only a single 1-leg Direct route for unseeded map locations", () => {
    const customRoutes = findOfflineItineraries(
      BUNDLED_CITY_PACKS,
      "Woji Estate Road",
      "Waterlines Junction",
      {
        originPin: {
          label: "Woji Estate Road",
          latitude: 4.8285,
          longitude: 7.0512,
          nearestStopSlug: "artillery",
        },
      },
    );
    expect(customRoutes.length).toBe(1);
    const top = customRoutes[0]!;
    expect(top.strategyLabel).toBe("Direct");
    expect(top.transferCount).toBe(0);
    expect(top.legs.length).toBe(1);
    expect(top.legs[0]?.originName).toBe("Woji Estate Road");
    expect(top.legs[0]?.destinationSlug).toBe("waterlines");
    expect(top.legs[0]?.calloutLabel).toBe("");
  });

  it("should keep community-traced detours visible as the primary route even when longer than unedited sub-segments", () => {
    const detourCoords: readonly (readonly [number, number])[] = [
      [7.009962, 4.815535],
      [6.9852, 4.8215],
      [6.9794, 4.8388],
      [6.9841, 4.8542],
      [6.9918, 4.8624],
      [6.9985, 4.86705],
    ];
    const packsWithDetour = BUNDLED_CITY_PACKS.map((pack) =>
      pack.pack_id !== "ng-rivers-ph"
        ? pack
        : {
            ...pack,
            corridors: [
              {
                slug: "traced-waterlines-to-rumuokoro",
                origin_slug: "waterlines",
                destination_slug: "rumuokoro",
                callout_label: "Rumuokoro via Ada George",
                vehicle_modes: ["bus" as const],
                coordinates: detourCoords,
                off_peak_fare_min: 300,
                off_peak_fare_max: 350,
                peak_fare_min: 300,
                peak_fare_max: 400,
                headway_minutes: 8,
                estimated_minutes: 24,
                verification_status: "community_traced",
              },
              ...pack.corridors,
            ],
          },
    );

    const results = findOfflineItineraries(
      packsWithDetour,
      "Waterlines Junction",
      "Rumuokoro Junction",
    );
    expect(results.length).toBeGreaterThanOrEqual(1);
    const primaryLeg = results[0]!.legs[0]!;
    expect(primaryLeg.corridorSlug).toBe("traced-waterlines-to-rumuokoro");
    expect(primaryLeg.coordinates).toEqual(detourCoords);
  });

  it("should snap traced waypoints to streets via preview endpoint and fallback cleanly to OSRM", async () => {
    const snappedStreetCurve = [
      [6.9985, 4.86705],
      [6.9951, 4.8582],
      [6.9924, 4.8471],
      [6.9998, 4.8315],
      [7.009962, 4.815535],
    ];
    const fetchMock = vi.fn().mockImplementation(async (input: string) => {
      if (input.includes("/api/v1/routes/trace-preview")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          code: "Ok",
          routes: [
            {
              distance: 7420,
              geometry: { coordinates: snappedStreetCurve },
              legs: [{ steps: [{ maneuver: { modifier: "straight" } }] }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const snapped = await snapWaypointsToStreets([
      [6.9985, 4.86705],
      [6.9924, 4.8471],
      [7.009962, 4.815535],
    ]);
    expect(snapped.didSnap).toBe(true);
    expect(snapped.coordinates.length).toBeGreaterThanOrEqual(4);
    expect(snapped.coordinates[0]).toEqual([6.9985, 4.86705]);
    expect(snapped.coordinates[snapped.coordinates.length - 1]).toEqual([7.009962, 4.815535]);
    vi.unstubAllGlobals();
  });
});
