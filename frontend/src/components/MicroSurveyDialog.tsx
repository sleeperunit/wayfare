import { useEffect, useRef, useState } from "react";
import type { SurveyAnswerInput } from "../api/client";
import type { PendingSurveyItem, TripCondition, VehicleMode } from "../types";
import {
  attachModalLightDismissFallback,
  closeDialogSmoothly,
  syncFieldAriaValidity,
} from "../utils/form_aria_sync";
import { DissolveInput } from "./DissolveInput";
import { IconArrowRight, IconClose, IconVehicle } from "./Icons";

export interface SurveyPromptTarget {
  readonly id: string;
  readonly targetKind: "dispatch" | "question";
  readonly origin_label: string;
  readonly destination_label: string;
}

interface MicroSurveyDialogProps {
  readonly survey: PendingSurveyItem | SurveyPromptTarget | null;
  readonly currencySymbol: string;
  readonly onClose: () => void;
  readonly onSubmit: (targetId: string, payload: SurveyAnswerInput, isQuestion?: boolean) => Promise<void>;
}

const FARE_PRESETS = [200, 300, 400, 500, 1000, 2000] as const;
const MODE_OPTIONS: readonly { slug: VehicleMode; label: string }[] = [
  { slug: "bus", label: "Bus" },
  { slug: "minibus", label: "Mini-bus" },
  { slug: "keke", label: "Keke" },
  { slug: "shared_cab", label: "Drop / Cab" },
  { slug: "intercity_sienna", label: "Sienna" },
];
const CONDITION_OPTIONS: readonly { slug: TripCondition; label: string }[] = [
  { slug: "normal", label: "Normal" },
  { slug: "traffic_gridlock", label: "Hold-up (Traffic)" },
  { slug: "rain", label: "Raining" },
  { slug: "fuel_surge", label: "Fuel Hike" },
];

export function MicroSurveyDialog({
  survey,
  currencySymbol,
  onClose,
  onSubmit,
}: MicroSurveyDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [fareValue, setFareValue] = useState("");
  const [vehicleMode, setVehicleMode] = useState<VehicleMode>("bus");
  const [condition, setCondition] = useState<TripCondition>("normal");
  const [landmarkTip, setLandmarkTip] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isShaking, setIsShaking] = useState(false);

  const triggerShake = (): void => {
    setIsShaking(false);
    window.requestAnimationFrame(() => {
      setIsShaking(true);
      window.setTimeout(() => setIsShaking(false), 430);
    });
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const detachFallback = attachModalLightDismissFallback(dialog);
    const handleClose = (): void => {
      dialog.returnValue = "";
      onClose();
    };
    dialog.addEventListener("close", handleClose);
    return () => {
      detachFallback();
      dialog.removeEventListener("close", handleClose);
    };
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (survey && !dialog.open) {
      setFareValue("");
      setSubmitError(null);
      setLandmarkTip("");
      setCondition("normal");
      dialog.showModal();
    } else if (!survey && dialog.open) {
      void closeDialogSmoothly(dialog);
    }
  }, [survey]);

  const getTargetMeta = (): { id: string; isQuestion: boolean } | null => {
    if (!survey) return null;
    if ("targetKind" in survey) {
      return { id: survey.id, isQuestion: survey.targetKind === "question" };
    }
    return { id: survey.dispatch_id, isQuestion: false };
  };

  const handleSubmit = async (submitEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    submitEvent.preventDefault();
    const meta = getTargetMeta();
    if (!meta) return;
    const form = submitEvent.currentTarget;
    if (!form.checkValidity()) {
      form.querySelectorAll<HTMLInputElement>("input").forEach(syncFieldAriaValidity);
      triggerShake();
      form.reportValidity();
      return;
    }
    setIsSaving(true);
    try {
      await onSubmit(
        meta.id,
        {
          is_skipped: false,
          fare_amount: Math.round(Number(fareValue)),
          vehicle_mode: vehicleMode,
          condition,
          landmark_tip: landmarkTip.trim() || undefined,
        },
        meta.isQuestion,
      );
      await closeDialogSmoothly(dialogRef.current, "answered");
    } catch (failure) {
      setSubmitError(failure instanceof Error ? failure.message : "Could not send your answer.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleSkip = async (): Promise<void> => {
    const meta = getTargetMeta();
    if (!meta) return;
    if (meta.isQuestion) {
      await closeDialogSmoothly(dialogRef.current, "skipped");
      return;
    }
    setIsSaving(true);
    try {
      await onSubmit(
        meta.id,
        {
          is_skipped: true,
          condition: "normal",
        },
        false,
      );
      await closeDialogSmoothly(dialogRef.current, "skipped");
    } catch (failure) {
      setSubmitError(failure instanceof Error ? failure.message : "Could not skip this question.");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      id="micro-survey-dialog"
      aria-labelledby="micro-survey-title"
      closedby="any"
      data-testid="micro-survey-dialog"
    >
      {survey ? (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.65rem",
              marginBottom: "0.55rem",
            }}
          >
            <h2 id="micro-survey-title" style={{ fontSize: "1.15rem" }}>
              How much is this route right now?
            </h2>
            <button
              type="button"
              className="btn btn-icon"
              aria-label="Close fare check"
              onClick={() => void closeDialogSmoothly(dialogRef.current, "cancel")}
            >
              <IconClose size={18} />
            </button>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "0.35rem",
              padding: "0.55rem 0.75rem",
              marginBottom: "0.9rem",
              borderRadius: "var(--radius-sm)",
              background: "var(--surface-subtle)",
              border: "1px solid var(--border-hairline)",
              fontWeight: 700,
              fontSize: "0.92rem",
            }}
          >
            <span>{survey.origin_label}</span>
            <IconArrowRight size={14} />
            <span>{survey.destination_label}</span>
          </div>

          {submitError ? <p role="alert">{submitError}</p> : null}
          <form
            className={isShaking ? "is-shaking" : ""}
            onSubmit={(submitEvent) => void handleSubmit(submitEvent)}
            noValidate
          >
            <div className="field">
              <label>Quick Tap ({currencySymbol})</label>
              <div className="chip-row tabular-nums">
                {FARE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="chip"
                    aria-pressed={fareValue === String(preset)}
                    onClick={() => setFareValue(String(preset))}
                  >
                    {currencySymbol}
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label htmlFor="survey-fare-input">Exact Fare ({currencySymbol})</label>
              <DissolveInput
                id="survey-fare-input"
                clearLabel="Clear fare amount"
                className="tabular-nums"
                type="number"
                inputMode="numeric"
                min={50}
                max={250000}
                step={1}
                required
                value={fareValue}
                onValueChange={setFareValue}
                onBlur={(blurEvent) => syncFieldAriaValidity(blurEvent.currentTarget)}
                aria-invalid="false"
                data-error="survey-fare-error"
                placeholder="Type amount e.g. 400"
                autoFocus
              />
              <div id="survey-fare-error" className="error-msg">
                Enter a fare between {currencySymbol}50 and {currencySymbol}250,000.
              </div>
            </div>

            <div className="field">
              <label>Vehicle</label>
              <div className="chip-row">
                {MODE_OPTIONS.map((option) => (
                  <button
                    key={option.slug}
                    type="button"
                    className="chip"
                    aria-pressed={vehicleMode === option.slug}
                    onClick={() => setVehicleMode(option.slug)}
                  >
                    <IconVehicle mode={option.slug} size={14} />
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>Traffic / Weather</label>
              <div className="chip-row">
                {CONDITION_OPTIONS.map((option) => (
                  <button
                    key={option.slug}
                    type="button"
                    className="chip"
                    aria-pressed={condition === option.slug}
                    onClick={() => setCondition(option.slug)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label htmlFor="survey-tip">Quick Tip (optional)</label>
              <DissolveInput
                id="survey-tip"
                clearLabel="Clear quick tip"
                maxLength={200}
                value={landmarkTip}
                onValueChange={setLandmarkTip}
                placeholder="e.g. Board under the flyover"
              />
            </div>

            <div className="chip-row" style={{ justifyContent: "space-between", marginTop: "0.4rem" }}>
              <button
                type="button"
                className="btn"
                disabled={isSaving}
                onClick={() => void handleSkip()}
              >
                Skip
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={isSaving}
                data-testid="submit-survey-btn"
              >
                {isSaving ? "Sending..." : "Send Fare"}
              </button>
            </div>
          </form>
        </>
      ) : null}
    </dialog>
  );
}
