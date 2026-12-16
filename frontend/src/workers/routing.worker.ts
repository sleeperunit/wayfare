import {
  type CustomEndpointsInput,
  findOfflineItineraries,
} from "../domain/offline_router";
import type { CompiledCityPack, ItineraryResult } from "../types";

export interface RoutingWorkerRequest {
  readonly requestId: string;
  readonly packs: readonly CompiledCityPack[];
  readonly originQuery: string;
  readonly destinationQuery: string;
  readonly customEndpoints?: CustomEndpointsInput;
}

export interface RoutingWorkerResponse {
  readonly requestId: string;
  readonly itineraries: ItineraryResult[];
}

self.addEventListener("message", (event: MessageEvent<RoutingWorkerRequest>) => {
  const { requestId, packs, originQuery, destinationQuery, customEndpoints } = event.data;
  const itineraries = findOfflineItineraries(
    packs,
    originQuery,
    destinationQuery,
    customEndpoints,
  );
  const reply: RoutingWorkerResponse = { requestId, itineraries };
  self.postMessage(reply);
});
