import { NATIONWIDE_COMMUTE_ZONES } from "../packs/nigeria_states";
import type { UserPreferences } from "../types";
import type { useOfflineOutbox } from "../useOfflineOutbox";
import { IconClose } from "./Icons";
import { OfflinePlaces } from "./OfflinePlaces";

interface PreferencesPanelProps {
  readonly preferences: UserPreferences;
  readonly outbox: ReturnType<typeof useOfflineOutbox>;
  readonly onUpdatePreferences: (nextPrefs: UserPreferences) => Promise<void>;
  readonly onTogglePush: () => Promise<void>;
  readonly isPushBusy: boolean;
  readonly onSyncPacks: () => Promise<void>;
  readonly onSimulateMotion: () => void;
}

type SettingsProps = Pick<PreferencesPanelProps, "preferences" | "onUpdatePreferences">;
type NotificationsProps = SettingsProps & Pick<PreferencesPanelProps, "onTogglePush" | "isPushBusy">;
const MAX_WEEKLY_CHECK_INS = 7;

export function PreferencesPanel(props: PreferencesPanelProps) {
  return (
    <dialog
      id="preferences-popover"
      popover="auto"
      aria-labelledby="prefs-title"
      data-testid="preferences-popover"
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <h2 id="prefs-title" style={{ fontSize: "1.12rem" }}>Settings</h2>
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
        No account required. Changing these settings won&apos;t request your location.
      </p>
      <NotificationControls {...props} />
      <SurveySchedule {...props} />
      <OfflinePlaces />
      <CommuteZones {...props} />
      <DeviceControls {...props} />
    </dialog>
  );
}

function NotificationControls({
  preferences, onUpdatePreferences, onTogglePush, isPushBusy,
}: NotificationsProps) {
  const toggleLabel = preferences.isPushEnabled ? "Turn Off Notifications" : "Turn On Notifications";
  const isPaused = preferences.isSurveysPaused;
  return (
    <div className="chip-row" style={{ marginBottom: "0.75rem" }}>
      <button
        type="button"
        className="btn btn-primary"
        disabled={isPushBusy}
        aria-busy={isPushBusy}
        onClick={() => void onTogglePush()}
        data-testid="enable-push-btn"
      >
        {isPushBusy ? "Updating Notifications…" : toggleLabel}
      </button>
      <button
        type="button"
        className="btn"
        onClick={() => void onUpdatePreferences({ ...preferences, isSurveysPaused: !isPaused })}
      >
        {isPaused ? "Resume Fare Questions" : "Pause Fare Questions"}
      </button>
    </div>
  );
}

function SurveySchedule({ preferences, onUpdatePreferences }: SettingsProps) {
  return (
    <div className="field">
      <label htmlFor="weekly-survey-cap" className="tabular-nums">
        Max fare check-ins per week: <strong>{preferences.weeklySurveyCap}</strong>
      </label>
      <input
        id="weekly-survey-cap"
        type="range"
        min={0}
        max={MAX_WEEKLY_CHECK_INS}
        value={preferences.weeklySurveyCap}
        onChange={({ currentTarget }) => void onUpdatePreferences({
          ...preferences, weeklySurveyCap: currentTarget.valueAsNumber,
        })}
      />

    </div>
  );
}

function CommuteZones({ preferences, onUpdatePreferences }: SettingsProps) {
  const selected = preferences.commuteZoneSlugs;
  const toggleZone = (zoneSlug: string): void => {
    const nextZones = selected.includes(zoneSlug)
      ? selected.filter((entry) => entry !== zoneSlug)
      : [...selected, zoneSlug];
    void onUpdatePreferences({ ...preferences, commuteZoneSlugs: nextZones });
  };

  return (
    <div className="field" role="group" aria-labelledby="commute-zones-title">
      <label id="commute-zones-title">Areas You Travel Often</label>
      <span className="field-hint">
        Pick areas where you don&apos;t mind answering quick fare questions from other riders.
      </span>
      <div className="chip-row" style={{ marginTop: "0.25rem" }}>
        {NATIONWIDE_COMMUTE_ZONES.map((zone) => (
          <button
            key={zone.slug}
            type="button"
            className="chip"
            aria-pressed={selected.includes(zone.slug)}
            onClick={() => toggleZone(zone.slug)}
          >
            {zone.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function DeviceControls({
  preferences, onUpdatePreferences, onSyncPacks, onSimulateMotion, outbox,
}: PreferencesPanelProps) {
  const isPaused = preferences.isMotionPulsePaused;
  return (
    <div
      className="chip-row"
      style={{ paddingTop: "0.75rem", borderTop: "1px solid var(--border-hairline)" }}
    >
      <button
        type="button"
        className="btn"
        onClick={() => void onUpdatePreferences({ ...preferences, isMotionPulsePaused: !isPaused })}
      >
        {isPaused ? "Resume Motion Reminder" : "Pause Motion Reminder"}
      </button>
      <button
        type="button"
        className="btn"
        onClick={onSimulateMotion}
        data-testid="simulate-motion-btn"
      >
        Test Ride Detection
      </button>
      <button type="button" className="btn" onClick={() => void onSyncPacks()}>
        Refresh Offline Routes
      </button>
      <ReportStatus outbox={outbox} />
    </div>
  );
}

function ReportStatus({ outbox }: Pick<PreferencesPanelProps, "outbox">) {
  return (
    <>
      {outbox.queuedCount > 0 ? (
        <div className="chip-row">
          <span className="field-hint tabular-nums">{outbox.queuedCount} waiting to send</span>
          {navigator.onLine && !outbox.isRetrying ? (
            <button type="button" className="btn" onClick={outbox.refreshOutbox}>Retry now</button>
          ) : null}
        </div>
      ) : null}
      {outbox.rejected.map((report) => (
        <div className="field" key={report.idempotencyKey}>
          <strong>Not sent: {report.label}</strong>
          <span className="field-hint">
            {report.rejectionStatus === 409
              ? "This submission conflicts with an earlier answer or an expired question."
              : "The server rejected this report. Check the details before submitting again."}
          </span>
          <button type="button" className="btn" onClick={() => void outbox.dismissRejected(report)}>
            Discard saved copy
          </button>
        </div>
      ))}
    </>
  );
}
