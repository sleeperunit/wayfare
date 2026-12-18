import { useEffect, useState } from "react";
import { snapWaypointsToStreets } from "../api/road_snapper";
import type { ItineraryResult, RouteLegOption } from "../types";

const REQUEST_SPACING_MS = 1_000;
const EMPTY: readonly RouteLegOption[] = [];

/** Preview only the visible trip, not every background corridor or every pack at startup. */
export function useStreetLegs(itinerary: ItineraryResult | null, enabled: boolean) {
  const legs = itinerary?.legs ?? EMPTY;
  const [preview, setPreview] = useState<{
    original: typeof legs; refined: typeof legs;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const pending = legs.filter((leg) => leg.legKind === "transit" && leg.roadWaypoints?.length);
    if (!pending.length) return;
    const controller = new AbortController();
    let refined = legs;
    let timer: number;
    async function refineNext(): Promise<void> {
      const leg = pending.shift();
      if (!leg?.roadWaypoints || controller.signal.aborted) return;
      const road = await snapWaypointsToStreets(leg.roadWaypoints, controller.signal, "display");
      if (controller.signal.aborted) return;
      if (road.didSnap || road.roadSection) {
        refined = refined.map((current) => current !== leg ? current : {
          ...leg, coordinates: road.coordinates, hasRoadPreview: road.didSnap, roadSection: road.roadSection,
        });
        setPreview({ original: legs, refined });
      }
      if (pending.length) timer = window.setTimeout(refineNext, REQUEST_SPACING_MS);
    }
    timer = window.setTimeout(refineNext, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [enabled, legs]);

  return preview?.original === legs ? preview.refined : legs;
}
