import { NATIONWIDE_COMMUTE_ZONES } from "../packs/nigeria_states";
import type { UserPreferences } from "../types";
import { IconClose } from "./Icons";

interface PreferencesPanelProps {
  readonly preferences: UserPreferences;
  readonly queuedMutationCount: number;
  readonly onUpdatePreferences: (nextPrefs: UserPreferences) => Promise<void>;
  readonly onEnablePush: () => Promise<void>;
  readonly onSyncPacks: () => Promise<void>;
  readonly onSimulateMotion: () => void;
}

export function PreferencesPanel({
  preferences,
  queuedMutationCount,
  onUpdatePreferences,
  onEnablePush,
  onSyncPacks,
  onSimulateMotion,
}: PreferencesPanelProps) {
  const toggleZone = (zoneSlug: string): void => {
    const exists = preferences.commuteZoneSlugs.includes(zoneSlug);
    const nextZones = exists
      ? preferences.commuteZoneSlugs.filter((entry) => entry !== zoneSlug)
      : [...preferences.commuteZoneSlugs, zoneSlug];
    void onUpdatePreferences({ ...preferences, commuteZoneSlugs: nextZones });
  };

  return (
    <dialog
      id="preferences-popover"
      popover="auto"
      aria-labelledby="prefs-title"
      data-testid="preferences-popover"
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.65rem",
          marginBottom: "0.35rem",
        }}
      >
        <h2 id="prefs-title" style={{ fontSize: "1.12rem" }}>
          Settings
        </h2>
        <button
          type="button"
          className="btn btn-icon"
          aria-label="Close settings"
          popoverTarget="preferences-popover"
          popoverTargetAction="hide"
        >
          <IconClose size={18} />
        </button>
      </div>

      <p className="field-hint" style={{ marginTop: 0, marginBottom: "0.9rem" }}>
        No account required. Your fare reports are completely anonymous.
      </p>

      <div className="field">
        <label>Areas You Travel Often</label>
        <span className="field-hint">
          Pick areas where you don&apos;t mind answering quick fare questions from other riders.
        </span>
        <div className="chip-row" style={{ marginTop: "0.25rem" }}>
          {NATIONWIDE_COMMUTE_ZONES.map((zone) => (
            <button
              key={zone.slug}
              type="button"
              className="chip"
              aria-pressed={preferences.commuteZoneSlugs.includes(zone.slug)}
              onClick={() => toggleZone(zone.slug)}
            >
              {zone.label}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label htmlFor="weekly-survey-cap" className="tabular-nums">
          Max fare check-ins per week: <strong>{preferences.weeklySurveyCap}</strong>
        </label>
        <input
          id="weekly-survey-cap"
          type="range"
          min={0}
          max={7}
          value={preferences.weeklySurveyCap}
          onChange={(changeEvent) =>
            void onUpdatePreferences({
              ...preferences,
              weeklySurveyCap: Number.parseInt(changeEvent.target.value, 10),
            })
          }
        />
      </div>

      <div className="chip-row" style={{ marginBottom: "0.75rem" }}>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void onEnablePush()}
          data-testid="enable-push-btn"
        >
          {preferences.isPushEnabled ? "Notifications Active" : "Turn On Notifications"}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() =>
            void onUpdatePreferences({
              ...preferences,
              isSurveysPaused: !preferences.isSurveysPaused,
            })
          }
        >
          {preferences.isSurveysPaused ? "Resume Fare Questions" : "Pause Fare Questions"}
        </button>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "0.5rem",
          paddingTop: "0.75rem",
          borderTop: "1px solid var(--border-hairline)",
        }}
      >
        <div className="chip-row">
          <button type="button" className="btn" onClick={() => void onSyncPacks()}>
            Refresh Offline Routes
          </button>
          <button
            type="button"
            className="btn"
            onClick={onSimulateMotion}
            data-testid="simulate-motion-btn"
          >
            Test Ride Detection
          </button>
        </div>

        {queuedMutationCount > 0 ? (
          <span className="field-hint tabular-nums">
            <strong>{queuedMutationCount}</strong> saved offline
          </span>
        ) : null}
      </div>
    </dialog>
  );
}
