import "fake-indexeddb/auto";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreferencesPanel } from "../src/components/PreferencesPanel";
import type { UserPreferences } from "../src/types";

const preferences: UserPreferences = {

  commuteZoneSlugs: ["choba-uniport", "waterlines"],
  weeklySurveyCap: 2,
  quietHoursStart: "22:00",
  quietHoursEnd: "06:30",
  isPushEnabled: false,
  isMotionPulsePaused: false,
  isSurveysPaused: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PreferencesPanel", () => {
  it("shows legacy Choba selections and keeps motion, survey and area changes independent", async () => {
    const props = panelProps();
    await renderPanel(props);
    const choba = screen.getByText(/Choba/);
    expect(choba.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(choba);
    expect(props.onUpdatePreferences).toHaveBeenLastCalledWith({
      ...preferences, commuteZoneSlugs: ["waterlines"],
    });
    fireEvent.click(screen.getByText("Pause Motion Reminder"));
    expect(props.onUpdatePreferences).toHaveBeenLastCalledWith({
      ...preferences, isMotionPulsePaused: true,
    });
    fireEvent.click(screen.getByText("Pause Fare Questions"));
    expect(props.onUpdatePreferences).toHaveBeenLastCalledWith({
      ...preferences, isSurveysPaused: true,
    });
    expect(props.onTogglePush).not.toHaveBeenCalled();
  });

  it("allows opting out of weekly check-ins", async () => {
    const props = panelProps();
    await renderPanel(props);
    fireEvent.change(screen.getByLabelText(/Max fare check-ins/), { target: { value: "0" } });
    expect(props.onUpdatePreferences).toHaveBeenLastCalledWith({ ...preferences, weeklySurveyCap: 0 });

  });

  it("offers both notification actions, disabling only push while it is busy", async () => {
    const props = panelProps();
    const { rerender } = await renderPanel(props);
    fireEvent.click(screen.getByText("Turn On Notifications"));
    rerender(<PreferencesPanel {...props} isPushBusy />);
    const busy = screen.getByTestId("enable-push-btn");
    expect(busy.hasAttribute("disabled")).toBe(true);
    expect(busy.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(busy);
    fireEvent.click(screen.getByText("Pause Fare Questions"));
    expect(props.onUpdatePreferences).toHaveBeenCalledTimes(1);
    expect(props.onTogglePush).toHaveBeenCalledTimes(1);
    rerender(<PreferencesPanel {...props} preferences={{ ...preferences, isPushEnabled: true }} />);
    fireEvent.click(screen.getByText("Turn Off Notifications"));
    expect(props.onTogglePush).toHaveBeenCalledTimes(2);
  });

  it("downloads only the selected state, shows credits and allows offline removal after a stale refresh", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ places: [{
      id: "library", name: "Library", state: "akwa-ibom", latitude: 5.05, longitude: 7.89,
      kind: "library", aliases: [], locality: "Uyo", address: "", source: "community", attribution: "Wayfare community",
    }], next_cursor: null })).mockResolvedValueOnce(new Response(null, { status: 409 }));
    vi.stubGlobal("fetch", request);
    const { rerender } = await renderPanel(panelProps());
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("Offline places by state"));
    fireEvent.click(screen.getByRole("option", { name: "Akwa Ibom" }));
    fireEvent.click(screen.getByText("Download places"));
    await screen.findByText(/1 place.*Wayfare community/);
    expect(request.mock.calls[0]?.[0]).toContain("/places/offline?state=akwa-ibom&limit=1000");
    fireEvent.click(screen.getByText("Refresh places"));
    await screen.findByText(/directory changed/);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    rerender(<PreferencesPanel {...panelProps()} />);
    expect(screen.getByText("Refresh places").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByText("Remove places"));
    await screen.findByText("Places removed.");
    expect(screen.queryByText(/Wayfare community/)).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });
});

async function renderPanel(props: ReturnType<typeof panelProps>) {
  const panel = render(<PreferencesPanel {...props} />);
  // jsdom does not implement showPopover on the settings dialog.
  screen.getByTestId("preferences-popover").setAttribute("open", "");
  await waitFor(() => expect(screen.getByLabelText("Offline places by state").hasAttribute("disabled")).toBe(false));
  return panel;
}

function panelProps() {
  return {
    preferences,
    outbox: {
      queuedCount: 0, rejected: [], isRetrying: false,
      refreshOutbox: vi.fn(), onQueued: vi.fn(), dismissRejected: vi.fn(),
    },
    isPushBusy: false,
    onUpdatePreferences: vi.fn<(next: UserPreferences) => Promise<void>>(),
    onTogglePush: vi.fn<() => Promise<void>>(),
    onSyncPacks: vi.fn<() => Promise<void>>(),
    onSimulateMotion: vi.fn<() => void>(),
  };
}
