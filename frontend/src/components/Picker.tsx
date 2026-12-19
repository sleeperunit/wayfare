import { Fragment, useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { DissolveInput } from "./DissolveInput";
import { IconCheck, IconChevronDown, IconSearch } from "./Icons";

export interface PickerOption {
  readonly code: string;
  readonly label: string;
  readonly group?: string;
  readonly hint?: string;
  readonly badge?: string;
}

interface PickerProps {
  readonly id: string;
  readonly label: string;
  readonly options: readonly PickerOption[];
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder: string;
  readonly disabled?: boolean;
  readonly compact?: boolean;
}

interface MenuProps extends PickerProps {
  readonly menuId: string;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly close: () => void;
}

export function Picker(props: PickerProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const menuId = useId();
  const selected = props.options.find((option) => option.code === props.value);
  const expanded = open && !props.disabled;
  useLayoutEffect(() => {
    if (props.disabled) close();
  }, [props.disabled, close]);
  return <>
    <button
      ref={trigger} id={props.id} type="button" disabled={props.disabled}
      className={`picker-trigger${props.compact ? " is-compact" : ""}`}
      aria-label={`${props.label}: ${selected?.label ?? props.placeholder}`}
      aria-haspopup="dialog" aria-expanded={expanded} aria-controls={expanded ? menuId : undefined}
      data-testid={props.compact ? "region-focus-select" : undefined}
      onClick={() => setOpen(!open)}
      onKeyDown={(event) => {
        if (props.disabled || event.nativeEvent.isComposing) return;
        if (expanded && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          return close();
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(true);
      }}
    >
      <span className="picker-dot" aria-hidden="true" />
      <span className="picker-value">{selected?.label ?? props.placeholder}</span>
      {selected?.badge && <span className="picker-badge">{selected.badge}</span>}
      <IconChevronDown size={15} className="picker-chevron" />
    </button>
    {expanded && <PickerMenu {...props} trigger={trigger} menuId={menuId} close={close} />}
  </>;
}

function PickerMenu(props: MenuProps) {
  const { trigger, label, menuId, value, close } = props;
  const panel = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(value);
  const filter = query.trim().toLowerCase();
  const matches = props.options.filter(({ label, hint }) => `${label} ${hint ?? ""}`.toLowerCase().includes(filter));
  const index = Math.max(0, matches.findIndex(({ code }) => code === cursor));
  const active = matches[index];
  const listId = `${menuId}-options`;
  const activeId = active && `${listId}-${active.code}`;
  usePickerLayer(trigger, panel, close);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function finish(option?: PickerOption): void {
    if (option) props.onChange(option.code);
    close();
    trigger.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key !== "Escape" && event.target instanceof HTMLButtonElement) return;
    const next = nextIndex(event.key, index, matches.length);
    if (next === null && event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") return finish();
    if (event.key === "Enter" && active) return finish(active);
    if (next !== null && matches[next]) setCursor(matches[next].code);
  }

  return (
    <div ref={panel} id={menuId} role="dialog" aria-label={label}
      popover={typeof HTMLElement.prototype.showPopover === "function" ? "manual" : undefined}
      className="picker-menu" onKeyDown={navigate} data-testid={props.compact ? "region-picker-menu" : undefined}>
      <div className="picker-filter">
        <IconSearch size={16} />
        <DissolveInput role="combobox" aria-label={props.placeholder} placeholder={props.placeholder}
          aria-expanded="true" aria-autocomplete="list" aria-controls={listId} aria-activedescendant={activeId}
          autoComplete="off" spellCheck={false} clearLabel="Clear filter" clearTabIndex={0} value={query}
          onValueChange={(text) => { setQuery(text); setCursor(text.trim() ? "" : value); }} />
      </div>
      <div className="picker-list" role="listbox" id={listId} aria-label={label} tabIndex={-1} aria-activedescendant={activeId}>
        {matches.map((option, position) => (
          <Fragment key={option.code}>
            {option.group && option.group !== matches[position - 1]?.group && (
              <div className="suggestion-section-label" role="presentation">{option.group}</div>
            )}
            <button id={`${listId}-${option.code}`} type="button" role="option" tabIndex={-1}
              className="picker-option" aria-selected={option.code === value} data-active={option === active}
              data-testid={props.compact ? `region-option-${option.code}` : undefined}
              onMouseDown={(event) => event.preventDefault()} onClick={() => finish(option)}>
              <span>{option.label}{option.hint && <small>{option.hint}</small>}</span>
              {option.badge && <span className="picker-badge">{option.badge}</span>}
              {option.code === value && <IconCheck size={16} />}
            </button>
          </Fragment>
        ))}
      </div>
      {!active && <div role="status" className="field-hint">No matches. Try a shorter name.</div>}
    </div>
  );
}

function nextIndex(key: string, index: number, count: number): number | null {
  switch (key) {
    case "ArrowDown": return Math.min(count - 1, index + 1);
    case "ArrowUp": return Math.max(0, index - 1);
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

function usePickerLayer(
  trigger: RefObject<HTMLButtonElement | null>, panel: RefObject<HTMLDivElement | null>, close: () => void,
): void {
  useLayoutEffect(() => {
    const button = trigger.current;
    const menu = panel.current;
    if (!button || !menu) return;
    const controller = new AbortController();
    const { signal } = controller;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !button.contains(event.target) && !menu.contains(event.target)) close();
    };
    const align = () => positionMenu(button, menu);
    menu.showPopover?.();
    align();
    // Leave room to browse on touch screens instead of opening the keyboard immediately.
    const coarse = window.matchMedia?.("(pointer: coarse)").matches;
    menu.querySelector<HTMLElement>(coarse ? "[role=listbox]" : "input")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", dismiss, { capture: true, signal });
    document.addEventListener("focusin", dismiss, { signal });
    window.addEventListener("resize", align, { signal });
    window.addEventListener("scroll", align, { capture: true, signal });
    window.visualViewport?.addEventListener("resize", align, { signal });
    window.visualViewport?.addEventListener("scroll", align, { signal });
    button.closest("dialog")?.addEventListener("beforetoggle", close, { signal });
    return () => {
      controller.abort();
      if (menu.isConnected) menu.hidePopover?.();
    };
  }, [trigger, panel, close]);
}

function positionMenu(button: HTMLElement, menu: HTMLElement): void {
  const bounds = button.getBoundingClientRect();
  const viewport = window.visualViewport;
  const left = (viewport?.offsetLeft ?? 0) + 10;
  const top = (viewport?.offsetTop ?? 0) + 10;
  const right = left + (viewport?.width ?? window.innerWidth) - 20;
  const bottom = top + (viewport?.height ?? window.innerHeight) - 20;
  const width = Math.min(Math.max(304, bounds.width), right - left);
  const below = bottom - bounds.bottom - 7;
  const above = bounds.top - top - 7;
  const flip = below < 300 && above > below;
  const height = Math.min(bottom - top, Math.max(180, flip ? above : below));
  menu.dataset.side = flip ? "above" : "below";
  Object.assign(menu.style, {
    width: `${width}px`, maxHeight: `${height}px`, left: `${Math.max(left, Math.min(bounds.left, right - width))}px`,
    top: flip ? "auto" : `${Math.max(top, Math.min(bounds.bottom + 7, bottom - height))}px`,
    bottom: flip ? `${window.innerHeight - Math.min(bottom, Math.max(bounds.top - 7, top + height))}px` : "auto",
  });
}
