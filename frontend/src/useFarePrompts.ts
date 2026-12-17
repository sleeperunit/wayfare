import { useEffect, useRef, useState } from "react";
import { fetchOpenCommunityQuestions, fetchPendingSurveys } from "./api/client";
import type { SurveyPromptTarget } from "./components/MicroSurveyDialog";
import type { LiveQuestionState, PendingSurveyItem } from "./types";

type FarePrompt = PendingSurveyItem | SurveyPromptTarget;
const SURVEY_PATH = "/survey/";

export function useFarePrompts(isEnabled: boolean, isOnline: boolean) {
  const [prompts, setPrompts] = useState<FarePrompt[]>([]);
  const [activeSurvey, setActiveSurvey] = useState<FarePrompt | null>(null);
  const hasOpenedLink = useRef(false);

  useEffect(() => {
    if (!isEnabled) {
      setPrompts([]);
      setActiveSurvey(null);
      return;
    }
    if (!isOnline) return;
    let isCancelled = false;
    void loadPrompts().then((available) => {
      if (isCancelled) return;
      setPrompts(available);
      if (hasOpenedLink.current) return;
      hasOpenedLink.current = true;
      const linked = available.find((prompt) =>
        "dispatch_id" in prompt && window.location.pathname === SURVEY_PATH + prompt.dispatch_id,
      );
      if (linked) setActiveSurvey(linked);
    });
    return () => { isCancelled = true; };
  }, [isEnabled, isOnline]);

  function dismissPrompt(targetId: string): void {
    setPrompts((current) => current.filter((prompt) =>
      ("dispatch_id" in prompt ? prompt.dispatch_id : prompt.id) !== targetId,
    ));
  }

  return { firstPendingPrompt: isEnabled ? prompts[0] : null, activeSurvey, setActiveSurvey, dismissPrompt };
}

async function loadPrompts(): Promise<FarePrompt[]> {
  const [surveys, questions] = await Promise.allSettled([
    fetchPendingSurveys(), fetchOpenCommunityQuestions(),
  ]);
  const pending = surveys.status === "fulfilled" ? surveys.value.filter(isCurrent) : [];
  const community = questions.status === "fulfilled" ? questions.value.filter(isCurrent) : [];
  return [...pending, ...community.map(asQuestionPrompt)];
}

function isCurrent(prompt: PendingSurveyItem | LiveQuestionState): boolean {
  return Date.parse(prompt.expires_at) > Date.now();
}

function asQuestionPrompt(question: LiveQuestionState): SurveyPromptTarget {
  return {
    id: question.question_id,
    targetKind: "question",
    origin_label: question.origin_label,
    destination_label: question.destination_label,
  };
}
