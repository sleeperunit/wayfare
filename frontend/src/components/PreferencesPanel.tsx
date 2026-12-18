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
      <header className="settings-header">
        <h2 id="prefs-title">Settings</h2>
        <button
          type="button"
          className="btn btn-icon"
          aria-label="Close settings"
          popoverTarget="preferences-popover"
          popoverTargetAction="hide"
        >
          <IconClose size={18} />
        </button>
      </header>
      <p className="field-hint">No account or location permission needed.</p>
      <section className="settings-section">
        <h3>Notifications and fare questions</h3>
        <NotificationControls {...props} />
        <SurveySchedule {...props} />
      </section>
      <RideReminders {...props} />
      <section className="settings-section">
        <h3>Offline access</h3>
        <OfflinePlaces />
        <button type="button" className="btn" onClick={() => void props.onSyncPacks()}>
          Refresh Offline Routes
        </button>
      </section>
      <ReportStatus outbox={props.outbox} />
      <CommuteZones {...props} />
    </dialog>
  );
}

function NotificationControls({
  preferences, onUpdatePreferences, onTogglePush, isPushBusy,
}: NotificationsProps) {
  const toggleLabel = preferences.isPushEnabled ? "Turn Off Notifications" : "Turn On Notifications";
  const isPaused = preferences.isSurveysPaused;
  return (
    <div className="chip-row">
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
      <label htmlFor="weekly-survey-cap" className="settings-limit tabular-nums">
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
    <section className="settings-section" role="group" aria-labelledby="commute-zones-title">
      <h3 id="commute-zones-title">Areas You Travel Often</h3>
      <p className="field-hint">Choose where you can answer other riders’ fare questions.</p>
      <div className="chip-row">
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
    </section>
  );
}

function RideReminders({
  preferences, onUpdatePreferences, onSimulateMotion,
}: SettingsProps & Pick<PreferencesPanelProps, "onSimulateMotion">) {
  const isPaused = preferences.isMotionPulsePaused;
  return (
    <section className="settings-section">
      <h3>Ride reminders</h3>
      <p className="field-hint">See “On a ride?” when Wayfare detects a possible trip.</p>
      <div className="chip-row">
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
      </div>
    </section>
  );
}

function ReportStatus({ outbox }: Pick<PreferencesPanelProps, "outbox">) {
  if (!outbox.queuedCount && !outbox.rejected.length) return null;
  return (
    <section className="settings-section">
      <h3>Unsent reports</h3>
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
              ? "This conflicts with an earlier answer or the question has expired."
              : "The server rejected this report. Check the details and try again."}
          </span>
          <button type="button" className="btn" onClick={() => void outbox.dismissRejected(report)}>
            Discard saved copy
          </button>
        </div>
      ))}
    </section>
  );
}
