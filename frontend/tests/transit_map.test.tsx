import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransitMap, type TracedRouteSavePayload } from "../src/components/TransitMap";
import { findOfflineItineraries } from "../src/domain/offline_router";
import { BUNDLED_CITY_PACKS } from "../src/packs/bundled_packs";

interface VectorStop {
  readonly properties: { slug: string; role: string; isTraceEnd: boolean };
  readonly geometry: { coordinates: readonly [number, number] };
}

interface StreetTap {
  readonly lngLat: { lng: number; lat: number };
  readonly point: { x: number; y: number };
}

const mapProps = { packs: BUNDLED_CITY_PACKS, activeItinerary: null, isOnline: true };
const vectorStops = new Map<string, VectorStop>();
const streetClicks = new Set<(tap: StreetTap) => void>();
const gestures = new Map<string, (event: StreetTap) => void>();
const dragPan = { isEnabled: () => true, enable: vi.fn(), disable: vi.fn() };
const canvas = document.createElement("canvas");
const fitBounds = vi.fn();
const panTo = vi.fn();
const hitTest = vi.fn<() => VectorStop[]>();
const selection = vi.fn();
const streetNetwork = vi.fn();
const activeRoute = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vectorStops.clear();
  hitTest.mockReturnValue([]);
});

// Capture the GeoJSON sent to the street map without loading WebGL or external tiles.
vi.mock("maplibre-gl", () => ({
  setWorkerUrl: vi.fn(),
  addProtocol: vi.fn(),
  Map: class {
    addSource = vi.fn();
    addLayer = vi.fn();
    fitBounds = fitBounds;
    panTo = panTo;
    queryRenderedFeatures = hitTest;
    resize = vi.fn();
    dragPan = dragPan;
    getCanvas = () => canvas;
    remove = () => { streetClicks.clear(); gestures.clear(); };

    on(event: string, listener: ((tap: StreetTap) => void) | string, layerHandler?: (event: StreetTap) => void): void {
      if (layerHandler) gestures.set(event, layerHandler);
      if (typeof listener !== "function") return;
      gestures.set(event, listener);
      if (event === "load") (listener as () => void)();
      if (event === "click") streetClicks.add(listener);
    }

    getSource(name: string) {
      if (name === "wayfare-selection") return { setData: selection };
      if (name === "wayfare-corridors") return { setData: streetNetwork };
      if (name === "wayfare-active-route") return { setData: activeRoute };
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

describe("TransitMap endpoint inspection", () => {
  it("offers full-precision From and To pins only from Street Map without refitting", async () => {
    const onPickOrigin = vi.fn();
    const onPickDestination = vi.fn();
    const props = { ...mapProps, onPickOrigin, onPickDestination };
    const { rerender } = render(<TransitMap {...props} isDockMinimized />);
    const diagram = screen.getByTestId("offline-schematic-svg");
    expect(screen.getByText("Not to scale")).toBeTruthy();
    fireEvent.pointerDown(diagram, { button: 0, clientX: 340, clientY: 180 });
    fireEvent.pointerUp(diagram, { button: 0, clientX: 340, clientY: 180 });
    fireEvent.click(diagram);
    expect(screen.queryByTestId("hub-inspector-banner")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Pin on Street Map" }));
    await screen.findByText("Tap the map to drop a pin");
    const longitude = 3.498765432;
    const latitude = 6.123456789;
    tapMap(longitude, latitude);
    const label = screen.getByText(/^Map pin/).textContent;
    expect(onPickOrigin).not.toHaveBeenCalled();
    expect(selection.mock.lastCall?.[0].features[0].geometry.coordinates).toEqual([longitude, latitude]);
    fireEvent.click(screen.getByRole("button", { name: "Start Here" }));
    expect(onPickOrigin).toHaveBeenCalledWith(label, { label, latitude, longitude, nearestStopSlug: "" });
    expect(selection.mock.lastCall?.[0].features).toEqual([]);
    rerender(<TransitMap {...props} />);
    tapMap(7.15, 4.85);
    const destination = screen.getByText(/^Map pin/).textContent;
    fireEvent.click(screen.getByRole("button", { name: "Go Here" }));
    expect(onPickDestination).toHaveBeenCalledWith(destination, {
      label: destination, latitude: 4.85, longitude: 7.15, nearestStopSlug: "",
    });
    expect(fitBounds).toHaveBeenCalledTimes(1);
    expect(panTo).not.toHaveBeenCalled();
  });

  it("only offers place reporting for an online, in-bounds street pin, never a GPS fix at the same spot", async () => {
    const latitude = 6.123456789;
    const longitude = 3.498765432;
    const onRequestLocation = vi.fn().mockResolvedValue({ latitude, longitude });
    const props = { ...mapProps, onPickOrigin: vi.fn(), onRequestLocation };
    const { rerender } = render(<TransitMap {...props} />);
    const reportButton = () => screen.queryByRole("button", { name: "Suggest a place" });
    await openStreetMap();
    tapMap(2.49, latitude);
    expect(reportButton()).toBeNull();
    tapMap(longitude, 14.01);
    expect(reportButton()).toBeNull();
    tapMap(2.5, 4);
    expect(reportButton()).not.toBeNull();
    tapMap(longitude, latitude);
    expect(reportButton()).not.toBeNull();
    expect(onRequestLocation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("locate-me-btn"));
    await screen.findByText("My location");
    expect(reportButton()).toBeNull();
    tapMap(longitude, latitude);
    expect(reportButton()).not.toBeNull();
    rerender(<TransitMap {...props} isOnline={false} />);
    expect(reportButton()).toBeNull();
  });

  it("prefers a rendered stop over the background and keeps both stop callbacks name-only", async () => {
    const onPickOrigin = vi.fn();
    const onPickDestination = vi.fn();
    render(<TransitMap {...mapProps} onPickOrigin={onPickOrigin} onPickDestination={onPickDestination} />);
    fireEvent.click(marker("waterlines"));
    fireEvent.click(screen.getByRole("button", { name: "Start Here" }));
    expect(onPickOrigin.mock.calls).toEqual([["Waterlines Junction"]]);
    await openStreetMap();
    tapMap(6.9984, 4.8671, "rumuokoro");
    expect(screen.queryByRole("button", { name: "Suggest a place" })).toBeNull();
    expect(hitTest).toHaveBeenCalledWith({ x: 320, y: 240 }, { layers: ["wayfare-stops-circle"] });
    fireEvent.click(screen.getByRole("button", { name: "Go Here" }));
    expect(onPickDestination.mock.calls).toEqual([["Rumuokoro Junction"]]);
  });

  it("reuses loaded pins at their current itinerary vertices, not a click or stale geometry", async () => {
    const originPin = { label: "Gate A", latitude: 4.82, longitude: 7.01, nearestStopSlug: "waterlines" };
    const destinationPin = { label: "Gate B", latitude: 4.87, longitude: 7.00, nearestStopSlug: "rumuokoro" };
    const [route] = findOfflineItineraries(BUNDLED_CITY_PACKS, "Gate A", "Gate B", { originPin, destinationPin });
    const leg = route!.legs[0]!;
    const onPickOrigin = vi.fn();
    const onPickDestination = vi.fn();
    const props = { ...mapProps, onPickOrigin, onPickDestination };
    const { rerender } = render(<TransitMap {...props} activeItinerary={route!} />);
    fireEvent.click(marker(leg.originSlug));
    fireEvent.click(screen.getByRole("button", { name: "Start Here" }));
    expect(onPickOrigin).toHaveBeenCalledWith("Gate A", { ...originPin, nearestStopSlug: "" });
    await openStreetMap();
    tapMap(7.001, 4.8701, leg.destinationSlug);
    expect(screen.queryByRole("button", { name: "Suggest a place" })).toBeNull();
    const coordinates = [[7.01, 4.82], [7.002, 4.872]] as const;
    rerender(<TransitMap {...props} activeItinerary={{ ...route!, legs: [{ ...leg, coordinates }] }} />);
    expect(vectorStops.get(leg.destinationSlug)?.geometry.coordinates).toEqual(coordinates[1]);
    fireEvent.click(screen.getByRole("button", { name: "Go Here" }));
    expect(onPickDestination).toHaveBeenCalledWith("Gate B", {
      label: "Gate B", latitude: 4.872, longitude: 7.002, nearestStopSlug: "",
    });
  });

  it("distinguishes a pinned estimate from a driving preview without refitting the same endpoints", async () => {
    const originPin = { label: "Agbama", latitude: 5.4991309, longitude: 7.4997195, nearestStopSlug: "" };
    const destination = "Low Cost Housing Estate";
    const [estimate] = findOfflineItineraries(BUNDLED_CITY_PACKS, originPin.label, destination, { originPin });
    const props = { ...mapProps, onPickOrigin: vi.fn() };
    const { rerender } = render(<TransitMap {...props} activeItinerary={estimate!} />);
    await openStreetMap();
    expect(activeRoute.mock.lastCall?.[0].features).toEqual([]);
    expect(screen.getByText(/Pins only, no road preview/)).toBeTruthy();
    const directRoadCoordinates = [[7.4997195, 5.4991309], [7.488493, 5.507493], [7.4821, 5.534458]] as const;
    const [preview] = findOfflineItineraries(BUNDLED_CITY_PACKS, originPin.label, destination, {
      originPin, directRoadCoordinates,
    });
    rerender(<TransitMap {...props} activeItinerary={preview!} />);
    expect(activeRoute.mock.lastCall?.[0].features[0]).toMatchObject({
      properties: { approximate: false }, geometry: { coordinates: directRoadCoordinates },
    });
    expect(screen.getByText(/Driving preview/)).toBeTruthy();
    expect(screen.queryByText(/Dashed paths are estimates/)).toBeNull();
    expect(fitBounds).toHaveBeenCalledTimes(1);
  });

  it("can use GPS offline without a stop pack and rejects invalid fixes", async () => {
    const onRequestLocation = vi.fn()
      .mockResolvedValueOnce({ latitude: Number.NaN, longitude: 0 })
      .mockResolvedValueOnce({ latitude: 5.125, longitude: 7.25 });
    const onPickDestination = vi.fn();
    const onLocationError = vi.fn();
    render(
      <TransitMap
        packs={[]}
        activeItinerary={null}
        isOnline={false}
        onRequestLocation={onRequestLocation}
        onLocationError={onLocationError}
        onPickDestination={onPickDestination}
      />,
    );
    fireEvent.click(screen.getByTestId("locate-me-btn"));
    await waitFor(() => expect(onLocationError).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("hub-inspector-banner")).toBeNull();
    fireEvent.click(screen.getByTestId("locate-me-btn"));
    fireEvent.click(await screen.findByRole("button", { name: "Go Here" }));
    expect(onPickDestination).toHaveBeenCalledWith("My location", {
      label: "My location", latitude: 5.125, longitude: 7.25, nearestStopSlug: "",
    });
  });

  it("only locates on request and offers the device fix even far from any stop", async () => {
    const fix = { latitude: 9.87654321, longitude: 5.01234567, accuracyMeters: 25, speedMps: null, timestampMs: 50 };
    const onRequestLocation = vi.fn().mockResolvedValue(fix);

    const onPickOrigin = vi.fn();
    const onRegionChange = vi.fn();
    render(<TransitMap {...mapProps} onRequestLocation={onRequestLocation} onPickOrigin={onPickOrigin}
      onRegionChange={onRegionChange} />);
    chooseRegion("rivers");
    await openStreetMap();
    expect(onRequestLocation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("locate-me-btn"));
    const start = await screen.findByRole("button", { name: "Start Here" });
    expect(onPickOrigin).not.toHaveBeenCalled();

    expect(onRegionChange.mock.calls).toEqual([["rivers"]]);
    expect(screen.getByTestId("region-focus-select").textContent).toBe("Rivers");
    expect(panTo).toHaveBeenCalledWith([fix.longitude, fix.latitude]);
    fireEvent.click(start);
    expect(onPickOrigin).toHaveBeenCalledWith("My location", {
      label: "My location", latitude: fix.latitude, longitude: fix.longitude, nearestStopSlug: "",
    });
  });
});

describe("TransitMap regions", () => {
  it("starts nationwide and limits Rivers and Abia to their own stops in both map styles", async () => {
    const onRegionChange = vi.fn();
    render(<TransitMap {...mapProps} onRegionChange={onRegionChange} onPickOrigin={vi.fn()} />);
    expect(screen.getByTestId("region-focus-select").textContent).toBe("All Nigeria");
    expect(marker("lagos-oshodi")).toBeTruthy();
    expect(marker("kano-sabon-gari")).toBeTruthy();
    expect(onRegionChange).not.toHaveBeenCalled();
    chooseRegion("rivers");
    expect(marker("choba-uniport")).toBeTruthy();
    expect(screen.queryByTestId("map-hub-calabar-etim-park")).toBeNull();
    expect(screen.queryByTestId("map-hub-uyo-itam-park")).toBeNull();
    expect(screen.queryByTestId("map-hub-osisioma-junction")).toBeNull();
    chooseRegion("abia");
    expect(marker("ariaria-junction")).toBeTruthy();
    expect(marker("fmc-umuahia")).toBeTruthy();
    expect(screen.queryByTestId("map-hub-waterlines")).toBeNull();
    await openStreetMap();
    expect(streetNetwork.mock.lastCall?.[0].features).toEqual([]);
    expect(vectorStops.has("osisioma-junction")).toBe(true);
    expect(vectorStops.has("owerri-control-post")).toBe(false);
    chooseRegion("rivers");
    expect(vectorStops.has("waterlines")).toBe(true);
    expect(vectorStops.has("isi-gate")).toBe(false);
    expect(vectorStops.has("calabar-etim-park")).toBe(false);
    expect(onRegionChange.mock.calls).toEqual([["rivers"], ["abia"], ["rivers"]]);
  });

  it("keeps an explicit choice during edits and never publishes automatic route focus", async () => {
    const route = findOfflineItineraries(BUNDLED_CITY_PACKS, "UniPort", "Mile 1")[0]!;
    const onRegionChange = vi.fn();
    const props = { ...mapProps, onRegionChange, onPickOrigin: vi.fn() };
    const { rerender } = render(<TransitMap {...props} activeItinerary={route} />);
    chooseRegion("lagos");
    await openStreetMap();
    rerender(<TransitMap {...props} activeItinerary={{ ...route }} />);
    rerender(<TransitMap {...props} />);
    expect(screen.getByTestId("region-focus-select").textContent).toBe("Lagos");
    expect(fitBounds).toHaveBeenCalledTimes(1);
    rerender(<TransitMap {...props} activeItinerary={route} />);
    expect(screen.getByTestId("region-focus-select").textContent).toBe("Active Route");
    expect(onRegionChange.mock.calls).toEqual([["lagos"]]);
    chooseRegion("nigeria");
    expect(onRegionChange.mock.calls).toEqual([["lagos"], ["nigeria"]]);
  });
});

describe("TransitMap trace endpoints", () => {
  it("reserves street taps for trace waypoints and moving the end while editing", async () => {
    const route = findOfflineItineraries(BUNDLED_CITY_PACKS, "Waterlines", "Rumuokoro")[0]!;
    render(<TransitMap {...mapProps} activeItinerary={route} onPickOrigin={vi.fn()} onSaveTracedRoute={vi.fn()} />);
    await openStreetMap();
    fireEvent.click(screen.getByTestId("toggle-trace-route-btn"));
    fireEvent.click(screen.getByRole("button", { name: "Snap to streets" }));
    tapMap(7.02, 4.84);
    expect(screen.getByText("Tap route (1)")).toBeTruthy();
    fireEvent.click(screen.getByTestId("trace-move-dest-btn"));
    tapMap(7.03, 4.85);
    expect(vectorStops.get("rumuokoro")?.geometry.coordinates).toEqual([7.03, 4.85]);
    expect(hitTest).not.toHaveBeenCalled();
    expect(screen.queryByTestId("hub-inspector-banner")).toBeNull();
    expect(screen.queryByText("Tap the map to drop a pin")).toBeNull();
  });
  it("restores street panning after cancellation, drops once on touch and ignores the synthetic click", async () => {
    const { saveTrace } = renderTrip("Waterlines", "Rumuokoro", true);
    fireEvent.click(screen.getByTestId("view-mode-street"));
    await waitFor(() => expect(vectorStops.has("rumuokoro")).toBe(true));
    fireEvent.click(screen.getByTestId("toggle-trace-route-btn"));
    fireEvent.click(screen.getByRole("button", { name: "Snap to streets" }));
    fireEvent.click(screen.getByTestId("trace-move-dest-btn"));
    const position = { x: 320, y: 240 };
    const gesture = {
      point: position, points: [position], lngLat: { lng: 7.03, lat: 4.85 }, preventDefault: vi.fn(),
      features: [vectorStops.get("rumuokoro")],
    };
    const send = (name: string) => act(() => gestures.get(name)!(gesture));
    send("touchstart");
    send("touchmove");
    expect(dragPan.disable).toHaveBeenCalledOnce();
    expect(vectorStops.get("rumuokoro")?.geometry.coordinates).toEqual([7.03, 4.85]);
    send("touchcancel");
    expect(vectorStops.get("rumuokoro")?.geometry.coordinates).not.toEqual([7.03, 4.85]);
    expect(dragPan.enable).toHaveBeenCalledOnce();
    tapMap(7.02, 4.84);
    send("touchstart");
    send("touchmove");
    send("touchend");
    tapMap(7.03, 4.85);
    expect(dragPan.enable).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId("save-traced-route-btn"));
    await screen.findByText("Edit Route");
    expect(saveTrace.mock.calls[0]![0]).toMatchObject({ destinationCoords: [7.03, 4.85], waypoints: [[7.02, 4.84]] });
  });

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
    expect(payload.snapToRoads).toBe(false);
    expect(payload.waypoints).toEqual(first!.coordinates.slice(1, -1));
    expect(payload.preSnappedCoordinates).toEqual([...first!.coordinates.slice(0, -1), payload.destinationCoords]);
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

async function openStreetMap(): Promise<void> {
  fireEvent.click(screen.getByTestId("view-mode-street"));
  await screen.findByText("Tap the map to drop a pin");
  await waitFor(() => expect(vectorStops.size).toBeGreaterThan(0));
}

function tapMap(lng: number, lat: number, slug?: string): void {
  hitTest.mockReturnValue(slug ? [vectorStops.get(slug)!] : []);
  act(() => {
    for (const listener of streetClicks) listener({ lngLat: { lng, lat }, point: { x: 320, y: 240 } });
  });
}

function chooseRegion(code: string): void {
  fireEvent.click(screen.getByTestId("region-focus-select"));
  fireEvent.click(screen.getByTestId(`region-option-${code}`));
}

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
