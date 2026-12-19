import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Picker } from "../src/components/Picker";

const options = [
  { code: "AB", label: "Abia", hint: "Umuahia" },
  { code: "LA", label: "Lagos", hint: "Ikeja" },
  { code: "RI", label: "Rivers", hint: "Port Harcourt" },
];

function pickerProps() {
  return { id: "state", label: "State", placeholder: "Find a state", options, value: "LA", onChange: vi.fn() };
}

describe("Picker keyboard interaction", () => {
  it("starts at the selection, navigates the visible options and returns focus after Enter", () => {
    const props = pickerProps();
    const parentKey = vi.fn();
    render(<form onKeyDown={parentKey}><Picker {...props} /></form>);
    const trigger = screen.getByRole("button", { name: "State: Lagos" });
    expect(fireEvent.keyDown(trigger, { key: "ArrowDown" })).toBe(false);
    const filter = screen.getByRole("combobox");
    expect(document.activeElement).toBe(filter);
    expect(trigger.getAttribute("aria-controls")).toBe(screen.getByRole("dialog").id);
    expect(filter.getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    expectActive(filter, /Lagos/);
    parentKey.mockClear();
    fireEvent.keyDown(filter, { key: "Home" });
    expectActive(filter, /Abia/);
    fireEvent.keyDown(filter, { key: "End" });
    expectActive(filter, /Rivers/);
    fireEvent.keyDown(filter, { key: "ArrowUp" });
    expectActive(filter, /Lagos/);
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    expectActive(filter, /Rivers/);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Lagos");
    expect(fireEvent.keyDown(filter, { key: "Enter" })).toBe(false);
    expect(parentKey).not.toHaveBeenCalled();
    expect(props.onChange.mock.calls).toEqual([["RI"]]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("never commits a stale selection after filtering to an empty list or replacing the options", () => {
    const props = pickerProps();
    const { rerender } = render(<Picker {...props} />);
    fireEvent.click(screen.getByRole("button"));
    const filter = screen.getByRole("combobox");
    fireEvent.change(filter, { target: { value: "Port" } });
    expectActive(filter, /Rivers/);
    fireEvent.change(filter, { target: { value: "missing" } });
    expect(screen.getByRole("status").textContent).toMatch(/No matches/);
    expect(filter.hasAttribute("aria-activedescendant")).toBe(false);
    for (const key of ["ArrowDown", "ArrowUp", "Enter"]) expect(fireEvent.keyDown(filter, { key })).toBe(false);
    expect(props.onChange).not.toHaveBeenCalled();
    fireEvent.change(filter, { target: { value: "umuahia" } });
    expectActive(filter, /Abia/);
    rerender(<Picker {...props} options={[]} />);
    expect(screen.queryByRole("option")).toBeNull();
    expect(fireEvent.keyDown(filter, { key: "Enter" })).toBe(false);
    expect(props.onChange).not.toHaveBeenCalled();
    rerender(<Picker {...props} />);
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(props.onChange.mock.calls).toEqual([["AB"]]);
  });

  it("leaves Enter on Clear filter to the button rather than picking the highlighted match", () => {
    const props = pickerProps();
    render(<Picker {...props} />);
    fireEvent.click(screen.getByRole("button"));
    const filter = screen.getByRole<HTMLInputElement>("combobox");
    fireEvent.change(filter, { target: { value: "port" } });
    const clear = screen.getByRole("button", { name: "Clear filter" });
    expect(clear.tabIndex).toBe(0);
    act(() => clear.focus());
    expect(fireEvent.keyDown(clear, { key: "Enter" })).toBe(true);
    // jsdom does not synthesize the native button activation from keydown.
    fireEvent.click(clear);
    expect(props.onChange).not.toHaveBeenCalled();
    expect(filter.value).toBe("");
    expect(document.activeElement).toBe(filter);
    expectActive(filter, /Lagos/);
  });

  it.each(["combobox", "listbox", "trigger"])("dismisses from the %s without escaping the parent dialog", (from) => {
    const props = pickerProps();
    const parentKey = vi.fn();
    render(<dialog open onKeyDown={parentKey}><Picker {...props} /></dialog>);
    const trigger = screen.getByRole("button");
    fireEvent.click(trigger);
    const focus = from === "trigger" ? trigger : screen.getByRole(from);
    act(() => focus.focus());
    expect(fireEvent.keyDown(focus, { key: "Escape" })).toBe(false);
    expect(parentKey).not.toHaveBeenCalled();
    expect(props.onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(fireEvent.keyDown(trigger, { key: "Escape" })).toBe(true);
    expect(parentKey).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a disabled menu or reuse its filter on re-enable", () => {
    const props = pickerProps();
    const { rerender } = render(<Picker {...props} />);
    const trigger = screen.getByRole("button");
    fireEvent.click(trigger);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "port" } });
    rerender(<Picker {...props} disabled />);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    rerender(<Picker {...props} value="AB" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expectActive(screen.getByRole("combobox"), /Abia/);
    expect(props.onChange).not.toHaveBeenCalled();
  });
});

function expectActive(filter: HTMLElement, name: RegExp): void {
  const option = screen.getByRole("option", { name });
  expect(option.getAttribute("data-active")).toBe("true");
  expect(filter.getAttribute("aria-activedescendant")).toBe(option.id);
}
