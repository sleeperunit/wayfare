import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchOpenCommunityQuestions, fetchPendingSurveys } from "../src/api/client";
import { useFarePrompts } from "../src/useFarePrompts";

vi.mock("../src/api/client", () => ({
  fetchOpenCommunityQuestions: vi.fn(), fetchPendingSurveys: vi.fn(),
}));

const question = {
  question_id: crypto.randomUUID(), pack_id: "ng-nationwide", origin_label: "Oshodi",
  destination_label: "Lekki", expires_at: new Date(Date.now() + 600_000).toISOString(),
  status: "open", dispatched_count: 0, received_response_count: 0, analysis: null,
};

afterEach(() => { vi.resetAllMocks(); });

describe("commuter prompts", () => {
  it("suppresses both kinds of prompt until enabled and clears an open prompt on pause", async () => {
    vi.mocked(fetchPendingSurveys).mockResolvedValue([]);
    vi.mocked(fetchOpenCommunityQuestions).mockResolvedValue([question]);
    const { result: prompts, rerender } = renderHook(
      (isEnabled: boolean) => useFarePrompts(isEnabled, true), { initialProps: false },
    );
    expect(fetchOpenCommunityQuestions).not.toHaveBeenCalled();
    expect(fetchPendingSurveys).not.toHaveBeenCalled();
    rerender(true);
    await waitFor(() => expect(prompts.current.firstPendingPrompt).toMatchObject({ id: question.question_id }));
    act(() => prompts.current.setActiveSurvey(prompts.current.firstPendingPrompt!));
    rerender(false);
    expect(prompts.current.activeSurvey).toBeNull();
    expect(prompts.current.firstPendingPrompt).toBeNull();
  });

  it("ignores late community questions after pausing", async () => {
    let releaseQuestions: () => void = () => { throw new Error("Questions were not requested"); };
    vi.mocked(fetchOpenCommunityQuestions).mockImplementation(() => new Promise((resolve) => {
      releaseQuestions = () => resolve([question]);
    }));
    vi.mocked(fetchPendingSurveys).mockResolvedValue([]);
    const { result: prompts, rerender } = renderHook(
      (isEnabled: boolean) => useFarePrompts(isEnabled, true), { initialProps: true },
    );
    rerender(false);
    await act(async () => releaseQuestions());
    expect(prompts.current.firstPendingPrompt).toBeNull();
  });
});
