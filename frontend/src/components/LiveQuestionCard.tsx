import type { FareSummaryView, LiveQuestionState } from "../types";
import { formatConditionLabel, IconArrowRight } from "./Icons";

interface LiveQuestionCardProps {
  readonly liveQuestion: LiveQuestionState;
  readonly currencySymbol: string;
  readonly isOwnLiveQuestion?: boolean;
  readonly onAnswerLiveQuestion: (question: LiveQuestionState) => void;
  readonly onRefreshQuestion: () => Promise<void>;
  readonly onDismissQuestion?: () => void;
}

interface SummaryProps {
  readonly summary: FareSummaryView;
  readonly currencySymbol: string;
}

export function LiveQuestionCard({ currencySymbol, ...props }: LiveQuestionCardProps) {
  const { liveQuestion, isOwnLiveQuestion } = props;
  const cached = liveQuestion.cached_summary;
  const summary = liveQuestion.analysis ?? (cached && cached.sample_count > 0 ? cached : null);
  return (
    <div className="telemetry-card" data-testid="live-question-card">
      <div className="question-header">
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: "0.73rem", fontWeight: 700, color: "var(--accent-amber)" }}>
            {liveQuestion.analysis ? "Recent Commuter Answers" : "Live Fare Question"}
          </div>
          <div className="question-route">
            <span>{liveQuestion.origin_label}</span>
            <IconArrowRight size={13} />
            <span>{liveQuestion.destination_label}</span>
          </div>
        </div>
        <QuestionControls {...props} />
      </div>
      {summary ? (
        <QuestionSummary summary={summary} currencySymbol={currencySymbol} />
      ) : (
        <p className="field-hint" style={{ margin: "0.3rem 0 0" }}>
          {questionStatus(liveQuestion.dispatched_count, isOwnLiveQuestion)}
        </p>
      )}
    </div>
  );
}

function QuestionControls({
  liveQuestion, isOwnLiveQuestion, onAnswerLiveQuestion, onRefreshQuestion, onDismissQuestion,
}: Omit<LiveQuestionCardProps, "currencySymbol">) {
  return (
    <div className="question-controls">
      {!isOwnLiveQuestion ? (
        <button
          type="button"
          className="btn"
          onClick={() => onAnswerLiveQuestion(liveQuestion)}
          data-testid="live-question-add-fare-btn"
        >
          Answer
        </button>
      ) : null}
      <button type="button" className="btn" onClick={() => void onRefreshQuestion()}>
        Refresh
      </button>
      {isOwnLiveQuestion && onDismissQuestion ? (
        <button
          type="button"
          className="btn"
          onClick={() => onDismissQuestion()}
          data-testid="dismiss-live-question-btn"
        >
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

function QuestionSummary({ summary, currencySymbol }: SummaryProps) {
  return (
    <div data-testid="live-analysis-summary" style={{ marginTop: "0.55rem" }}>
      <div className="question-median">
        <strong className="tabular-nums" style={{ fontSize: "1.08rem" }}>
          Median {currencySymbol}{summary.median_fare}
        </strong>
        <span className="suggestion-zone tabular-nums">
          {summary.sample_count} {summary.sample_count === 1 ? "report" : "reports"}
        </span>
      </div>
      <FareSpectrum summary={summary} currencySymbol={currencySymbol} />
      {summary.dominant_conditions.length > 0 ? (
        <p className="field-hint" style={{ margin: "0.6rem 0 0" }}>
          Traffic / Weather: {summary.dominant_conditions.map(formatConditionLabel).join(", ")}
        </p>
      ) : null}
      {summary.landmark_tips.length > 0 ? (
        <p className="boarding-note" style={{ margin: "0.38rem 0 0", color: "var(--ink-primary)" }}>
          Tip: {summary.landmark_tips[0]}
        </p>
      ) : null}
    </div>
  );
}

function FareSpectrum({ summary, currencySymbol }: SummaryProps) {
  const amounts = [
    ["Lowest", summary.min_fare],
    ["Typical", summary.median_fare],
    ["Highest", summary.max_fare],
  ] as const;
  return (
    <div className="fare-spectrum-bar tabular-nums">
      {amounts.map(([label, amount]) => (
        <div key={label} className="spectrum-stat">
          <div className="spectrum-stat-label">{label}</div>
          <div className="spectrum-stat-val" style={label === "Typical" ? { color: "var(--accent-emerald)" } : undefined}>
            {currencySymbol}{amount}
          </div>
        </div>
      ))}
    </div>
  );
}

function questionStatus(dispatchedCount: number, isOwnLiveQuestion = false): string {
  if (dispatchedCount > 0) {
    return `Asked ${dispatchedCount} people near this route. Tap Refresh in a moment to see replies.`;
  }
  return isOwnLiveQuestion
    ? "Waiting for riders in that area to share what they paid. Tap Refresh to check for new replies."
    : "Question posted for this route. Tap Answer if you know what this route costs today.";
}
