import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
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

describe("PreferencesPanel", () => {
  it("shows legacy Choba selections and keeps motion, survey and area changes independent", () => {
    const props = panelProps();
    render(<PreferencesPanel {...props} />);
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

  it("allows opting out of weekly check-ins", () => {
    const props = panelProps();
    render(<PreferencesPanel {...props} />);
    fireEvent.change(screen.getByLabelText(/Max fare check-ins/), { target: { value: "0" } });
    expect(props.onUpdatePreferences).toHaveBeenLastCalledWith({ ...preferences, weeklySurveyCap: 0 });

  });

  it("offers both notification actions, disabling only push while it is busy", () => {
    const props = panelProps();
    const { rerender } = render(<PreferencesPanel {...props} />);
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
});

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
