import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import type { ToastNotice } from "../types";
import { IconClose } from "./Icons";

interface ToastRegionProps {
  readonly toasts: readonly ToastNotice[];
  readonly onDismiss: (toastId: string) => void;
  readonly onClearAll: () => void;
}

const AUTO_DISMISS_MS = 8_000;
const EXIT_ANIMATION_MS = 230;

export function ToastRegion({ toasts, onDismiss, onClearAll }: ToastRegionProps) {
  const deckRef = useRef<HTMLDivElement | null>(null);
  const announcementRef = useRef<HTMLDivElement | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [closingIds, setClosingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isClearingStack, setIsClearingStack] = useState(false);

  // Manage Top-Layer manual popover lifecycle for the unified notification deck
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) {
      return;
    }
    deck.setAttribute("popover", "manual");
    try {
      if (toasts.length > 0) {
        if (typeof deck.showPopover === "function" && !deck.matches(":popover-open")) {
          deck.showPopover();
        }
      } else if (typeof deck.hidePopover === "function" && deck.matches(":popover-open")) {
        deck.hidePopover();
        setIsExpanded(false);
      }
    } catch {
      // Fallback for headless environments without native popover support
    }
  }, [toasts.length]);

  // Announce newest toast via ariaNotify or fallback live region
  useEffect(() => {
    const latest = toasts[toasts.length - 1];
    if (!latest) {
      return;
    }
    const docWithNotify = document as Document & { ariaNotify?: (text: string) => void };
    if (typeof docWithNotify.ariaNotify === "function") {
      docWithNotify.ariaNotify(latest.message);
    } else if (announcementRef.current) {
      announcementRef.current.textContent = latest.message;
    }
  }, [toasts]);

  const dismissSmoothly = useCallback(
    (toastId: string) => {
      setClosingIds((prev) => {
        if (prev.has(toastId)) return prev;
        const next = new Set(prev);
        next.add(toastId);
        return next;
      });
      window.setTimeout(() => {
        onDismiss(toastId);
        setClosingIds((prev) => {
          const next = new Set(prev);
          next.delete(toastId);
          return next;
        });
      }, EXIT_ANIMATION_MS);
    },
    [onDismiss],
  );

  const clearAllSmoothly = useCallback(() => {
    if (isClearingStack || toasts.length === 0) {
      return;
    }
    setIsClearingStack(true);
    window.setTimeout(() => {
      onClearAll();
      setIsClearingStack(false);
      setIsExpanded(false);
    }, EXIT_ANIMATION_MS);
  }, [isClearingStack, onClearAll, toasts.length]);

  // Auto-dismiss oldest toast smoothly when not hovered/focused
  useEffect(() => {
    if (toasts.length === 0 || isExpanded) {
      return;
    }
    const oldest = toasts[0];
    if (!oldest) {
      return;
    }
    const timer = window.setTimeout(() => {
      dismissSmoothly(oldest.id);
    }, AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [dismissSmoothly, isExpanded, toasts]);

  // Render newest toast at index 0 (front of the stack)
  const orderedNewToOld = [...toasts].reverse();

  return (
    <>
      <div className="visually-hidden" aria-live="polite" ref={announcementRef} />
      <div
        ref={deckRef}
        role="region"
        aria-label="Notifications"
        className={`toast-deck ${isExpanded ? "is-expanded" : ""} ${isClearingStack ? "is-clearing" : ""}`}
        onMouseEnter={() => setIsExpanded(true)}
        onMouseLeave={() => setIsExpanded(false)}
        onFocusCapture={() => setIsExpanded(true)}
        onBlurCapture={(blurEvent) => {
          if (!blurEvent.currentTarget.contains(blurEvent.relatedTarget as Node | null)) {
            setIsExpanded(false);
          }
        }}
        data-testid="toast-deck"
      >
        {toasts.length > 1 ? (
          <div className="toast-deck-toolbar">
            <span className="toast-deck-count tabular-nums">{toasts.length} notifications</span>
            <button
              type="button"
              className="toast-clear-all-btn"
              onClick={clearAllSmoothly}
              data-testid="toast-clear-all-btn"
            >
              Clear all
            </button>
          </div>
        ) : null}

        <div className="toast-stack-list">
          {orderedNewToOld.map((toast, depthIndex) => {
            const isClosing = closingIds.has(toast.id) || isClearingStack;
            return (
              <div
                key={toast.id}
                className={`toast-card ${isClosing ? "is-closing" : ""}`}
                style={
                  {
                    "--stack-index": depthIndex,
                    zIndex: 40 - depthIndex,
                  } as CSSProperties
                }
                data-testid="toast-notice"
              >
                <span className="toast-message">{toast.message}</span>
                <button
                  type="button"
                  className="btn btn-icon toast-dismiss-btn"
                  aria-label="Dismiss notification"
                  onClick={() => dismissSmoothly(toast.id)}
                >
                  <IconClose size={14} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
