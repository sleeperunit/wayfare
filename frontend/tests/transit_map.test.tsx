import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TransitMap, type TracedRouteSavePayload } from "../src/components/TransitMap";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";

interface VectorStop {
  readonly properties: { slug: string; role: string; isTraceEnd: boolean };
  readonly geometry: { coordinates: readonly [number, number] };
}

const vectorStops = new Map<string, VectorStop>();

// Capture the GeoJSON sent to the street map without loading WebGL or external tiles.
vi.mock("maplibre-gl", () => ({
  setWorkerUrl: vi.fn(),
  addProtocol: vi.fn(),
  Map: class {
    addSource = vi.fn();
    addLayer = vi.fn();
    fitBounds = vi.fn();
    resize = vi.fn();
    remove = vi.fn();

    on(event: string, listener: () => void): void {
      if (event === "load") listener();
    }

    getSource(name: string) {
      if (name !== "wayfare-stops") return undefined;
      return {
        setData({ features }: { features: VectorStop[] }): void {
          vectorStops.clear();
          for (const feature of features) vectorStops.set(feature.properties.slug, feature);
        },
      };
    }
  },
}));

describe("TransitMap trace endpoints", () => {
  it("moves only the selected transfer and saves that leg's endpoints", async () => {
    const { route, saveTrace } = renderTrip("UniPort", "Mile 1");
    const [first, second] = route.legs;
    expect(first?.destinationSlug).toBe("rumuokoro");
    const start = markerPosition("choba-uniport");
    const transfer = markerPosition("rumuokoro");
    const end = markerPosition("mile-1-park");
    fireEvent.click(screen.getByTestId("toggle-trace-route-btn"));
    expect(marker("rumuokoro").style.cursor).toBe("grab");
    expect(marker("mile-1-park").style.cursor).not.toBe("grab");
    moveEnd();
    expect(markerPosition("rumuokoro")).not.toEqual(transfer);
    expect(markerPosition("choba-uniport")).toEqual(start);
    expect(markerPosition("mile-1-park")).toEqual(end);
    fireEvent.click(screen.getByTestId("save-traced-route-btn"));
    await screen.findByText("Edit Route");
    const payload = saveTrace.mock.calls[0]![0];
    expect(payload).toMatchObject({
      originSlug: "choba-uniport", destinationSlug: "rumuokoro", isDestinationEdited: true,
      corridorSlug: first!.corridorSlug, originCoords: first!.coordinates[0],
    });
    expect(payload.destinationCoords).not.toEqual(first!.coordinates.at(-1));
    expect(payload.preSnappedCoordinates).toEqual([payload.originCoords, payload.destinationCoords]);
    expect(second!.originSlug).toBe(payload.destinationSlug);
  });

  it("restores the previous transfer on leg switch and on cancel", () => {
    renderTrip("UniPort", "Mile 1");
    fireEvent.click(screen.getByTestId("toggle-trace-route-btn"));
    const transfer = markerPosition("rumuokoro");
    const end = markerPosition("mile-1-park");
    moveEnd();
    fireEvent.click(screen.getByRole("button", { name: "Leg 2" }));
    expect(markerPosition("rumuokoro")).toEqual(transfer);
    expect(marker("rumuokoro").style.cursor).not.toBe("grab");
    expect(marker("mile-1-park").style.cursor).toBe("grab");
    expect(screen.queryByTestId("trace-draft-svg-path")).toBeNull();
    moveEnd();
    expect(markerPosition("mile-1-park")).not.toEqual(end);
    expect(markerPosition("rumuokoro")).toEqual(transfer);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(markerPosition("mile-1-park")).toEqual(end);
  });

  it("keeps a single corridor's destination editable and its origin fixed", async () => {
    const { route, saveTrace } = renderTrip("Waterlines", "Rumuokoro");
    const start = markerPosition("waterlines");
    const end = markerPosition("rumuokoro");
    fireEvent.click(screen.getByTestId("toggle-trace-route-btn"));
    expect(marker("rumuokoro").style.cursor).toBe("grab");
    moveEnd();
    expect(markerPosition("waterlines")).toEqual(start);
    expect(markerPosition("rumuokoro")).not.toEqual(end);
    fireEvent.click(screen.getByTestId("save-traced-route-btn"));
    await screen.findByText("Edit Route");
    expect(saveTrace).toHaveBeenCalledWith(expect.objectContaining({
      corridorSlug: "ph-waterlines-rumuokoro", originSlug: "waterlines", destinationSlug: "rumuokoro",
      originCoords: route.legs[0]!.coordinates[0], isDestinationEdited: true,
    }));
  });

  it("marks the transit-to-walk transfer as editable without relabeling the street map endpoints", async () => {
    const { route } = renderTrip("FMC Umuahia", "Okpara Square", true);
    const savedTransfer = route.legs[0]!.coordinates.at(-1);
    fireEvent.click(screen.getByTestId("toggle-trace-route-btn"));
    fireEvent.click(screen.getByRole("button", { name: "Snap to streets" }));
    moveEnd();
    fireEvent.click(screen.getByTestId("view-mode-street"));
    await waitFor(() => expect(vectorStops.get("isi-gate")?.properties.role).toBe("transfer"));
    expect(vectorStops.get("fmc-umuahia")?.properties).toMatchObject({ role: "origin", isTraceEnd: false });
    expect(vectorStops.get("isi-gate")?.properties).toMatchObject({ role: "transfer", isTraceEnd: true });
    expect(vectorStops.get("okpara-square")?.properties).toMatchObject({ role: "dest", isTraceEnd: false });
    expect(vectorStops.get("world-bank")?.properties.role).toBe("hub");
    const start = vectorStops.get("fmc-umuahia")!.geometry.coordinates;
    const end = vectorStops.get("okpara-square")!.geometry.coordinates;
    expect(vectorStops.get("isi-gate")!.geometry.coordinates).not.toEqual(savedTransfer);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(vectorStops.get("isi-gate")!.geometry.coordinates).toEqual(savedTransfer);
    expect(vectorStops.get("fmc-umuahia")!.geometry.coordinates).toEqual(start);
    expect(vectorStops.get("okpara-square")!.geometry.coordinates).toEqual(end);
  });
});

function renderTrip(origin: string, destination: string, isOnline = false) {
  const route = findOfflineItineraries(BUNDLED_CITY_PACKS, origin, destination)[0]!;
  const saveTrace = vi.fn<(payload: TracedRouteSavePayload) => Promise<void>>().mockResolvedValue(undefined);
  render(
    <TransitMap
      packs={BUNDLED_CITY_PACKS}
      activeItinerary={route}
      isOnline={isOnline}
      onSaveTracedRoute={saveTrace}
    />,
  );
  const diagram = screen.getByTestId("offline-schematic-svg");
  vi.spyOn(diagram, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1024, 768));
  return { route, saveTrace };
}

function marker(slug: string): HTMLElement {
  return screen.getByTestId(`map-hub-${slug}`);
}

function markerPosition(slug: string): readonly [string | null, string | null] {
  const circle = marker(slug).querySelector("circle[stroke]")!;
  return [circle.getAttribute("cx"), circle.getAttribute("cy")];
}

function moveEnd(): void {
  const diagram = screen.getByTestId("offline-schematic-svg");
  const pointer = { button: 0, clientX: 705, clientY: 360 };
  fireEvent.click(screen.getByTestId("trace-move-dest-btn"));
  fireEvent.pointerDown(diagram, pointer);
  fireEvent.pointerUp(diagram, pointer);
}
