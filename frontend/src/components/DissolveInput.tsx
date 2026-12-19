import { useRef, useState } from "react";
import { IconClose } from "./Icons";

interface DissolveInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> {
  readonly value: string;
  readonly onValueChange: (nextValue: string) => void;
  readonly variant?: "field" | "bare";
  readonly clearLabel?: string;
  readonly clearTabIndex?: 0 | -1;
}

export function DissolveInput({
  value,
  onValueChange,
  variant = "field",
  clearLabel = "Clear text",
  clearTabIndex = -1,
  className = "",
  onBlur,
  onFocus,
  ...restProps
}: DissolveInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [ghostText, setGhostText] = useState<string | null>(null);
  const [ghostNonce, setGhostNonce] = useState(0);

  const handleClear = (mouseEvent: React.MouseEvent<HTMLButtonElement>): void => {
    mouseEvent.preventDefault();
    if (!value) {
      return;
    }
    setGhostText(value);
    setGhostNonce((curr) => curr + 1);
    onValueChange("");
    inputRef.current?.focus();
    window.setTimeout(() => {
      setGhostText((curr) => (curr === value ? null : curr));
    }, 280);
  };

  const wrapClass =
    variant === "bare" ? "dissolve-input-wrap is-bare" : "dissolve-input-wrap is-field";

  return (
    <div className={wrapClass}>
      <input
        {...restProps}
        ref={inputRef}
        value={value}
        onFocus={onFocus}
        onBlur={onBlur}
        onChange={(changeEvent) => onValueChange(changeEvent.target.value)}
        className={`${variant === "bare" ? "route-bare-input" : ""} ${value ? "has-clear-btn" : ""} ${className}`.trim()}
      />

      {ghostText ? (
        <span key={ghostNonce} className="dissolve-ghost-text" aria-hidden="true">
          {ghostText}
        </span>
      ) : null}

      {value.length > 0 && !restProps.disabled && !restProps.readOnly ? (
        <button
          type="button"
          className="input-clear-btn"
          aria-label={clearLabel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleClear}
          tabIndex={clearTabIndex}
        >
          <IconClose size={13} />
        </button>
      ) : null}
    </div>
  );
}
