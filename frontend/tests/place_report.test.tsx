import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaceReport } from "../src/components/PlaceReport";
import { saveRegisteredDeviceId } from "../src/storage/anonymous_identity";

const pin = { latitude: 6.123456789, longitude: 3.498765432 };
const deviceId = crypto.randomUUID();
const request = vi.fn<typeof fetch>();

beforeAll(() => {
  // jsdom exposes the dialog element but not its top-layer methods.
  if (typeof HTMLDialogElement.prototype.showModal === "function") return;
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement, result = "") {
      this.returnValue = result;
      this.open = false;
      this.dispatchEvent(new Event("close"));
    },
  });
  return () => {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  };
});

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", request.mockReset());
});

afterEach(() => { vi.unstubAllGlobals(); });

describe("street pin reports", () => {
  it("does not create an identity or send requests when editing, rejecting invalid names or cancelling", async () => {
    openReport();
    for (const name of ["   ", " A ", "!!", "Gate\u200bA", "A".repeat(129)]) {
      changeName(name);
      submit();
      expect(screen.getByRole("alert").textContent).toMatch(/two letters or numbers/);
    }
    changeName("North Gate");
    fireEvent.change(screen.getByLabelText(/Local name/), { target: { value: " ! " } });
    submit();
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Suggest a place" }));
    expect(screen.getByLabelText<HTMLInputElement>("Public place name").value).toBe("");
    expect(await indexedDB.databases()).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it("signs the exact pin, keeps the draft and key through a failed retry and reconnect, then confirms review", async () => {
    await saveRegisteredDeviceId(deviceId);
    request.mockRejectedValueOnce(new TypeError("Connection lost"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(accepted());
    const { rerender } = openReport();
    changeName("  Ọjà Gate  ");
    fireEvent.change(screen.getByLabelText(/Local name/), { target: { value: "  Main Gate " } });
    fireEvent.click(screen.getByLabelText("Place category"));
    fireEvent.click(screen.getByRole("option", { name: "Bus stop" }));
    submit();
    await screen.findByRole("alert");
    expect(screen.getByLabelText<HTMLInputElement>("Public place name").value).toBe("  Ọjà Gate  ");
    rerender(<PlaceReport {...pin} isOnline={false} />);
    expect(screen.getByText(/Reconnect/)).toBeTruthy();
    submit();
    rerender(<PlaceReport {...pin} isOnline />);
    expect(request).toHaveBeenCalledTimes(1);
    submit();
    await screen.findByRole("alert");
    changeName("Ọjà Gate");
    submit();
    await screen.findByText("Place submitted for review.");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Suggest a place" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
    const key = requestKey(0);
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    for (const [url, options] of request.mock.calls) {
      expect(new URL(String(url), location.href).pathname).toBe("/api/v1/places/reports");
      expect(options?.method).toBe("POST");
      expect(options?.headers).toMatchObject({
        "X-Device-Id": deviceId, "X-Signature": expect.any(String), "Idempotency-Key": key,
      });
      expect(JSON.parse(String(options?.body))).toEqual({
        name: "Ọjà Gate", alternate_name: "Main Gate", kind: "bus_stop", ...pin,
      });
    }
  });

  it("changes keys for edited reports but reuses the original key on undo, and only accepts 202", async () => {
    await saveRegisteredDeviceId(deviceId);
    request.mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockResolvedValueOnce(accepted());
    openReport();
    changeName("North Gate");
    submit();
    await screen.findByRole("alert");
    changeName("South Gate");
    expect(screen.queryByRole("alert")).toBeNull();
    submit();
    await screen.findByRole("alert");
    changeName("North Gate");
    submit();
    await screen.findByText("Place submitted for review.");
    expect(requestKey(1)).not.toEqual(requestKey(0));
    expect(requestKey(2)).toEqual(requestKey(0));
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      name: "North Gate", alternate_name: "", kind: "landmark", ...pin,
    });
  });

  it("registers only on explicit submit and blocks duplicate submissions until completion", async () => {
    const pending = Promise.withResolvers<Response>();
    request.mockResolvedValueOnce(Response.json({ device_id: deviceId }, { status: 201 }))
      .mockReturnValueOnce(pending.promise);
    openReport();
    changeName("Central Market");
    expect(request).not.toHaveBeenCalled();
    submit();
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls.map(([url]) => new URL(String(url), location.href).pathname)).toEqual([
      "/api/v1/devices/register", "/api/v1/places/reports",
    ]);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Submitting/ }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("Public place name").disabled).toBe(true);
    expect(fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }))).toBe(false);
    fireEvent.submit(screen.getByLabelText<HTMLButtonElement>("Place category").form!);
    pending.resolve(accepted());
    await screen.findByText("Place submitted for review.");
    expect(request).toHaveBeenCalledTimes(2);
  });
});

function openReport() {
  const view = render(<PlaceReport {...pin} isOnline />);
  fireEvent.click(screen.getByRole("button", { name: "Suggest a place" }));
  return view;
}

function changeName(value: string) {
  fireEvent.change(screen.getByLabelText("Public place name"), { target: { value } });
}

function submit() {
  fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
}

function requestKey(index: number) {
  return new Headers(request.mock.calls[index]?.[1]?.headers).get("Idempotency-Key");
}

function accepted() {
  return Response.json({ report_id: crypto.randomUUID() }, { status: 202 });
}
