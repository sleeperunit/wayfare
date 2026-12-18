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

const portHarcourt = BUNDLED_CITY_PACKS.find((pack) => pack.pack_id === "ng-rivers-ph")!;
const umuahia = BUNDLED_CITY_PACKS.find((pack) => pack.pack_id === "ng-abia-umuahia")!;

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

  it.each(["Badagry", "Yaba", "FUTO", "Lagos", "Berger", "Lekki", "Nsukka", "Port Harcourt"])(
    "does not route from an unrelated stop for %s", (query) => {
      expect(resolveStopMatches(BUNDLED_CITY_PACKS.flatMap((pack) => pack.stops), query)).toEqual([]);
      expect(findOfflineItineraries(BUNDLED_CITY_PACKS, query, "Rumuokoro")).toEqual([]);
    },
  );

  it("should format trip durations above 59 minutes into hours and minutes", () => {
    expect(formatDurationMinutes(18)).toBe("18 min");
    expect(formatDurationMinutes(59)).toBe("59 min");
    expect(formatDurationMinutes(60)).toBe("1 hr");
    expect(formatDurationMinutes(84)).toBe("1 hr 24 min");
    expect(formatDurationMinutes(120)).toBe("2 hrs");
    expect(formatDurationMinutes(135)).toBe("2 hrs 15 min");
  });

  it("should keep both UniPort to Mile 1 corridors and the change at Rumuokoro", () => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, "uniport", "mile 1");
    expect(options).toHaveLength(1);
    const route = options[0]!;
    expect(route).toMatchObject({
      strategyLabel: "Connecting route", transferCount: 1, totalMinutes: 47,
      totalFareMin: 0, totalFareMax: 0, hasUnpricedLegs: true,
    });
    expect(route.legs.map((leg) => leg.corridorSlug)).toEqual([
      "ph-choba-rumuokoro", "ph-rumuokoro-mile1",
    ]);
    for (const leg of route.legs) {
      const corridor = portHarcourt.corridors.find((candidate) => candidate.slug === leg.corridorSlug)!;
      const origin = portHarcourt.stops.find((stop) => stop.slug === corridor.origin_slug)!;
      expect(leg).toMatchObject({
        legKind: "transit", originSlug: corridor.origin_slug, destinationSlug: corridor.destination_slug,
        boardingHint: origin.boarding_hint, calloutLabel: corridor.callout_label,
        vehicleModes: corridor.vehicle_modes, estimatedMinutes: corridor.estimated_minutes,
        coordinates: corridor.coordinates,
      });
    }
  });

  it("should retain a priced leg and its driver callout when the next fare is unknown", () => {
    const corridors = portHarcourt.corridors.map((corridor) => {
      if (corridor.slug !== "ph-choba-rumuokoro") return corridor;
      return {
        ...corridor,
        callout_label: "Rumuokoro",
        off_peak_fare_min: 250, off_peak_fare_max: 300,
        peak_fare_min: 300, peak_fare_max: 350,
      };
    });
    const options = findOfflineItineraries([{ ...portHarcourt, corridors }], "uniport", "mile 1");
    expect(options).toMatchObject([{
      strategyLabel: "Connecting route", transferCount: 1, hasUnpricedLegs: true,
      totalFareMin: 250, totalFareMax: 350,
      legs: [
        { fareMin: 250, fareMax: 350, calloutLabel: "Rumuokoro" },
        { fareMin: 0, fareMax: 0, originSlug: "rumuokoro" },
      ],
    }]);
  });

  it.each(["world bank", "World Bank Housing Estate"])("should change at Isi Gate from %s", (origin) => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, origin, "umudike");
    expect(options).toMatchObject([{
      strategyLabel: "Connecting route", transferCount: 1,
      legs: [
        { corridorSlug: "um-worldbank-isigate", destinationSlug: "isi-gate" },
        { originSlug: "isi-gate", destinationSlug: "umudike-mouau" },
      ],
    }]);
  });

  it("should recognize a direct intercity corridor without a seeded fare", () => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, "waterlines", "isi gate");
    expect(options).toMatchObject([{
      strategyLabel: "Direct", transferCount: 0,
      totalFareMin: 0, totalFareMax: 0, hasUnpricedLegs: true,
      legs: [{
        corridorSlug: "corridor-waterlines-isigate",
        originSlug: "waterlines",
        destinationSlug: "isi-gate",
      }],
    }]);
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
  });

  it.each([
    ["Oshodi", "Ajah", "lagos-lekki-ajah", 1],
    ["Berger Abuja", "Sabon Gari Kano", "kano-sabon-gari", 4],
    ["Ikeja Underbridge", "Waterlines", "waterlines", 6],
  ] as const)("should keep connecting legs from %s to %s", (origin, destination, finalSlug, changes) => {
    const options = findOfflineItineraries(BUNDLED_CITY_PACKS, origin, destination);
    expect(options).toHaveLength(1);
    const route = options[0]!;
    expect(route.strategyLabel).toBe("Connecting route");
    expect(route.transferCount).toBe(changes);
    expect(route.legs).toHaveLength(changes + 1);
    expect(route.legs.at(-1)?.destinationSlug).toBe(finalSlug);
    expect(route.totalFareMax).toBe(0);
    for (const [index, leg] of route.legs.entries()) {
      if (index > 0) expect(leg.originSlug).toBe(route.legs[index - 1]!.destinationSlug);
    }
  });

  it("should route intermediate stops and reverse corridors across all hubs without dead ends", () => {
    const lowCost = findOfflineItineraries(
      BUNDLED_CITY_PACKS, "Isi Gate Central Hub", "Low Cost Housing Estate",
    );
    expect(lowCost).toMatchObject([{
      strategyLabel: "Estimated route", transferCount: 0,
      legs: [{ originSlug: "isi-gate", destinationSlug: "low-cost" }],
    }]);

    const fmcToEleme = findOfflineItineraries(BUNDLED_CITY_PACKS, "FMC Umuahia", "Eleme Junction");
    expect(fmcToEleme).toMatchObject([{ strategyLabel: "Connecting route", transferCount: 2 }]);
    expect(fmcToEleme[0]!.legs[0]?.originSlug).toBe("fmc-umuahia");
    expect(fmcToEleme[0]!.legs.at(-1)?.destinationSlug).toBe("eleme-junction");

    const graToAda = findOfflineItineraries(
      BUNDLED_CITY_PACKS, "GRA Junction", "Ada George (Location Junction)",
    );
    expect(graToAda).toMatchObject([{ strategyLabel: "Connecting route", transferCount: 1 }]);
  });

  it("should keep bundled roads within range of their endpoints", () => {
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

    const adaToWaterlines = findOfflineItineraries(BUNDLED_CITY_PACKS, "Ada George", "Waterlines");
    expect(adaToWaterlines).toMatchObject([{
      strategyLabel: "Connecting route", transferCount: 1,
      legs: [{ destinationSlug: "mile-3-park" }, { destinationSlug: "waterlines" }],
    }]);

    const waterlinesToEleme = findOfflineItineraries(BUNDLED_CITY_PACKS, "Waterlines", "Eleme Junction");
    expect(waterlinesToEleme).toMatchObject([{
      strategyLabel: "Estimated route", transferCount: 0,
      legs: [{ destinationSlug: "eleme-junction", corridorSlug: "ph-waterlines-oilmill" }],
    }]);
  });

  it("never treats an undeclared passing stop or reordered waypoints as boarding service", () => {
    const corridor = portHarcourt.corridors.find((route) => route.slug === "ph-rumuokoro-waterlines")!;
    for (const intermediate_stop_slugs of [[], ["gra-junction", "rumuola"]]) {
      const packs = [{ ...portHarcourt, corridors: [{ ...corridor, intermediate_stop_slugs }] }];
      expect(findOfflineItineraries(packs, "Rumuokoro", "Rumuola")).toEqual([]);
    }
    const [through] = findOfflineItineraries([portHarcourt], "Rumuokoro", "Waterlines");
    expect(through?.legs[0]?.roadWaypoints).toEqual([
      [6.9985, 4.86705], [7.005391, 4.832599], [7.00652, 4.823309], [7.009962, 4.815535],
    ]);
  });

  it("should slice road geometry at intermediate stops", () => {
    const waterlines = portHarcourt.stops.find((stop) => stop.slug === "waterlines")!;
    const garrison = portHarcourt.stops.find((stop) => stop.slug === "garrison")!;
    const subRoute = findOfflineItineraries(BUNDLED_CITY_PACKS, "Waterlines", "Garrison Junction");
    expect(subRoute).toHaveLength(1);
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
  });

  it("should stitch multi-hop roads for pin estimates without duplicating the transfer vertex", () => {
    const originPin = {
      label: "UniPort Road", latitude: 4.899, longitude: 6.906, nearestStopSlug: "choba-uniport",
    };
    const stitched = stitchRoadCoordinatesBetweenStops(
      BUNDLED_CITY_PACKS, originPin.nearestStopSlug, "waterlines",
    );
    const first = portHarcourt.corridors.find((corridor) => corridor.slug === "ph-choba-rumuokoro")!;
    const second = portHarcourt.corridors.find((corridor) => corridor.slug === "ph-rumuokoro-waterlines")!;
    expect(stitched).toEqual([...first.coordinates, ...second.coordinates.slice(1)]);
    const [route] = findOfflineItineraries(BUNDLED_CITY_PACKS, originPin.label, "Waterlines", {
      originPin,
    });
    expect(route?.strategyLabel).toBe("Estimated route");
    expect(route?.legs[0]?.coordinates.slice(1, -1)).toEqual(stitched);
  });

  it("should distinguish an inferred return from a connection ending in a walk", () => {
    const reverse = findOfflineItineraries(BUNDLED_CITY_PACKS, "FMC Umuahia", "Isi Gate");
    expect(reverse).toMatchObject([{
      strategyLabel: "Estimated route", transferCount: 0,
      legs: [{ corridorSlug: null, isInferred: true, coordinates: [[7.491887, 5.517297], [7.493593, 5.524044]] }],
    }]);
    const connecting = findOfflineItineraries(BUNDLED_CITY_PACKS, "FMC Umuahia", "Okpara Square");
    expect(connecting).toMatchObject([{
      strategyLabel: "Connecting route", transferCount: 0, totalMinutes: 10,
      legs: [
        { legKind: "transit", destinationSlug: "isi-gate" },
        { legKind: "walk_transfer", originSlug: "isi-gate", corridorSlug: null, fareMax: 0 },
      ],
    }]);
  });

  it("should not invent transit when walking is the only link or no route exists", () => {
    const stopsOnly = [{ ...umuahia, corridors: [] }];
    expect(findOfflineItineraries(stopsOnly, "Isi Gate", "Okpara Square")).toMatchObject([{
      strategyLabel: "Estimated route", transferCount: 0, hasUnpricedLegs: false,
      legs: [{ legKind: "walk_transfer", vehicleModes: ["walk"] }],
    }]);
    expect(findOfflineItineraries(stopsOnly, "Isi Gate", "Umudike")).toEqual([]);
    expect(findOfflineItineraries(BUNDLED_CITY_PACKS, "Isi Gate", "isigate")).toEqual([]);
    expect(findOfflineItineraries(BUNDLED_CITY_PACKS, "", "Umudike")).toEqual([]);
  });

  it("should estimate a custom pin route without claiming a known corridor", () => {
    const originPin = {
      label: "Woji Estate Road", latitude: 4.8285, longitude: 7.0512, nearestStopSlug: "artillery",
    };
    const customRoutes = findOfflineItineraries(BUNDLED_CITY_PACKS, originPin.label, "Waterlines Junction", {
      originPin,
    });
    expect(customRoutes.length).toBe(1);
    const top = customRoutes[0]!;
    expect(top.strategyLabel).toBe("Estimated route");
    expect(top.hasUnpricedLegs).toBe(true);
    expect(top.legs[0]?.corridorSlug).toBeNull();
    expect(top.legs[0]?.coordinates[0]).toEqual([7.0512, 4.8285]);
    expect(top.transferCount).toBe(0);
    expect(top.legs.length).toBe(1);
    expect(top.legs[0]?.originName).toBe("Woji Estate Road");
    expect(top.legs[0]?.destinationSlug).toBe("waterlines");
    expect(top.legs[0]?.calloutLabel).toBe("");
  });

  it("should keep snapped pin geometry and allow walking to a pin at the same hub", () => {
    const destinationPin = {
      label: "Market gate", latitude: 4.817, longitude: 7.01, nearestStopSlug: "waterlines",
    };
    const directRoadCoordinates = [[6.9985, 4.86705], [7.005, 4.8326], [7.01, 4.817]] as const;
    const snapped = findOfflineItineraries(BUNDLED_CITY_PACKS, "Rumuokoro", destinationPin.label, {
      destinationPin, directRoadCoordinates,
    });
    expect(snapped).toMatchObject([{
      strategyLabel: "Estimated route", hasUnpricedLegs: true,
      legs: [{ destinationSlug: "pin-dest-market-gate", coordinates: directRoadCoordinates }],
    }]);
    const walk = findOfflineItineraries(BUNDLED_CITY_PACKS, "Waterlines", destinationPin.label, {
      destinationPin,
    });
    expect(walk).toMatchObject([{
      strategyLabel: "Estimated route", hasUnpricedLegs: false, transferCount: 0,
      legs: [{ legKind: "walk_transfer", destinationName: destinationPin.label }],
    }]);
  });

  it.each([
    { callout_label: "Rumuokoro" },
    { off_peak_fare_min: 200, off_peak_fare_max: 250, peak_fare_min: 250, peak_fare_max: 300 },
  ])("should prefer a slower direct corridor with commuter details %o", (details) => {
    const corridors = portHarcourt.corridors.map((corridor) =>
      corridor.slug === "ph-waterlines-rumuokoro"
        ? { ...corridor, estimated_minutes: 180, ...details }
        : corridor,
    );
    const options = findOfflineItineraries([{ ...portHarcourt, corridors }], "Waterlines", "Rumuokoro");
    expect(options).toMatchObject([{
      strategyLabel: "Direct", totalMinutes: 180, legs: [{ corridorSlug: "ph-waterlines-rumuokoro" }],
    }]);
  });

  it("should prioritize a community-traced detour over the original road and faster connections", () => {
    const detourCoords: readonly (readonly [number, number])[] = [
      [7.009962, 4.815535],
      [6.9852, 4.8215],
      [6.9794, 4.8388],
      [6.9841, 4.8542],
      [6.9918, 4.8624],
      [6.9985, 4.86705],
    ];
    const original = portHarcourt.corridors.find((corridor) => corridor.slug === "ph-waterlines-rumuokoro")!;
    const trace = {
      ...original,
      slug: "traced-waterlines-to-rumuokoro",
      callout_label: "Rumuokoro via Ada George",
      coordinates: detourCoords,
      off_peak_fare_min: 300, off_peak_fare_max: 350,
      peak_fare_min: 350, peak_fare_max: 400,
      estimated_minutes: 180,
      verification_status: "community_traced",
    };
    const packsWithDetour = [{ ...portHarcourt, corridors: [trace, ...portHarcourt.corridors] }];
    const results = findOfflineItineraries(packsWithDetour, "Waterlines Junction", "Rumuokoro Junction");
    expect(results).toMatchObject([{
      strategyLabel: "Direct", transferCount: 0,
      totalFareMin: 300, totalFareMax: 400, hasUnpricedLegs: false,
      legs: [{ calloutLabel: "Rumuokoro via Ada George", estimatedMinutes: 180 }],
    }]);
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
