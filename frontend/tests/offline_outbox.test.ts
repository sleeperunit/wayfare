import "fake-indexeddb/auto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushOfflineOutbox, submitSurveyAnswerOrQueue, submitTripOrQueueOffline, type TripSubmitInput,
} from "../src/api/client";
import { saveRegisteredDeviceId } from "../src/storage/anonymous_identity";
import { listQueuedMutations, removeQueuedMutation } from "../src/storage/offline_store";
import { useOfflineOutbox } from "../src/useOfflineOutbox";

const trip: TripSubmitInput = {
  origin_label: "Oshodi", destination_label: "Lekki", vehicle_mode: "bus",
  currency_code: "NGN", fare_amount: 500, condition: "normal", time_bucket: "midday",
};
const transport = vi.fn<typeof fetch>();

beforeEach(async () => {
  await saveRegisteredDeviceId(crypto.randomUUID());
  vi.stubGlobal("fetch", transport);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  transport.mockReset();
  for (const report of await listQueuedMutations()) await removeQueuedMutation(report.idempotencyKey);
});

describe("offline reports", () => {
  it.each([408, 429, 503])("preserves the report and its key after repeated %i responses", async (status) => {
    transport.mockImplementation(async () => new Response(null, { status }));
    expect((await submitTripOrQueueOffline(trip)).queuedOffline).toBe(true);
    const [original] = await listQueuedMutations();
    expect(await flushOfflineOutbox()).toBe(0);
    expect(await listQueuedMutations()).toEqual([original]);
    transport.mockResolvedValueOnce(Response.json({ is_duplicate: true }));
    const attempts = await Promise.all([flushOfflineOutbox(), flushOfflineOutbox()]);
    expect(attempts).toEqual([1, 1]);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(await listQueuedMutations()).toEqual([]);
    for (const [, init] of transport.mock.calls) {
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(original?.idempotencyKey);
    }
  });

  it("honors Retry-After even across a forced flush", async () => {
    transport.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "30" } }));
    await submitTripOrQueueOffline(trip);
    expect(await flushOfflineOutbox()).toBe(0);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await listQueuedMutations()).toHaveLength(1);
  });

  it("does not queue invalid survey answers", async () => {
    transport.mockResolvedValueOnce(Response.json({ error: { message: "Invalid fare" } }, { status: 422 }));
    await expect(submitSurveyAnswerOrQueue(crypto.randomUUID(), {
      is_skipped: false, condition: "normal", fare_amount: 0,
    })).rejects.toThrow("Invalid fare");
    expect(await listQueuedMutations()).toHaveLength(0);
  });

  it("retains a rejected survey for review without counting it as delivered or retrying it", async () => {
    transport.mockRejectedValueOnce(new TypeError("Offline"));
    await submitSurveyAnswerOrQueue(crypto.randomUUID(), { is_skipped: true, condition: "normal" });
    transport.mockResolvedValueOnce(new Response(null, { status: 409 }));
    const notify = vi.fn();
    const { result: outbox } = renderHook(() => useOfflineOutbox(true, true, notify));
    await waitFor(() => expect(outbox.current.rejected).toHaveLength(1));
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/rejected/));
    expect(outbox.current.queuedCount).toBe(0);
    expect(await flushOfflineOutbox()).toBe(0);
    expect(transport).toHaveBeenCalledTimes(2);
    await act(() => outbox.current.dismissRejected(outbox.current.rejected[0]!));
    expect(await listQueuedMutations()).toEqual([]);
  });

  it("retries online without another reconnect", async () => {
    const notify = vi.fn();
    transport.mockRejectedValueOnce(new TypeError("Offline"));
    await submitTripOrQueueOffline(trip);
    transport.mockResolvedValueOnce(new Response(null, { status: 429 }));
    transport.mockResolvedValueOnce(Response.json({ is_duplicate: false }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { result: outbox } = renderHook(() => useOfflineOutbox(true, true, notify));
    await act(async () => {
      await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
        expect(await listQueuedMutations()).toHaveLength(0);
      });
    });
    expect(outbox.current.queuedCount).toBe(0);
    expect(transport).toHaveBeenCalledTimes(3);
  });
});
