/**
 * Modern web progressive-enhancement helpers for:
 * 1. Conditional Popover API polyfill loading (only when unsupported natively).
 * 2. Top-layer (<dialog> & [popover]) smooth exit transition fallback.
 * 3. Consistent ARIA aria-invalid / aria-describedby sync for :user-invalid forms.
 * 4. Modal light-dismiss fallback where HTMLDialogElement.closedBy is unsupported.
 */

let cachedSupportsDisplayTransition: boolean | undefined;

export function ensurePopoverPolyfillIfNeeded(): void {
  if (!Object.hasOwn(HTMLElement.prototype, "popover")) {
    void import("@oddbird/popover-polyfill");
  }
}

function canTransitionDisplay(): boolean {
  if (cachedSupportsDisplayTransition !== undefined) {
    return cachedSupportsDisplayTransition;
  }
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  void getComputedStyle(probe).display;
  probe.style.display = "none";
  cachedSupportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return cachedSupportsDisplayTransition;
}

function supportsTopLayerExit(): boolean {
  return Boolean(window.CSS?.supports?.("overlay", "auto")) && canTransitionDisplay();
}

export async function closeDialogSmoothly(
  dialog: HTMLDialogElement | null,
  returnValue = "",
): Promise<void> {
  if (!dialog || !dialog.open) {
    return;
  }
  if (!supportsTopLayerExit()) {
    dialog.setAttribute("data-closing", "");
    const animations =
      typeof dialog.getAnimations === "function" ? dialog.getAnimations({ subtree: true }) : [];
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((anim) => anim.finished)),
        new Promise((resolveTimer) => window.setTimeout(resolveTimer, 260)),
      ]);
    }
    dialog.removeAttribute("data-closing");
  }
  if (dialog.open) {
    dialog.close(returnValue);
  }
}

export function attachModalLightDismissFallback(dialog: HTMLDialogElement): () => void {
  let pressedOutside = false;
  const isOutside = (pointerEvent: PointerEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      pointerEvent.clientX < rect.left ||
      pointerEvent.clientX > rect.right ||
      pointerEvent.clientY < rect.top ||
      pointerEvent.clientY > rect.bottom
    );
  };
  const onPointerDown = (pointerEvent: PointerEvent): void => {
    pressedOutside = isOutside(pointerEvent);
  };
  const onPointerUp = (pointerEvent: PointerEvent): void => {
    if (!("closedBy" in HTMLDialogElement.prototype) && pressedOutside && isOutside(pointerEvent)) {
      void closeDialogSmoothly(dialog, "dismiss");
    }
  };
  const onCancel = (cancelEvent: Event): void => {
    if (!supportsTopLayerExit()) {
      cancelEvent.preventDefault();
      void closeDialogSmoothly(dialog, "cancel");
    }
  };
  dialog.addEventListener("pointerdown", onPointerDown);
  dialog.addEventListener("pointerup", onPointerUp);
  dialog.addEventListener("cancel", onCancel);
  return () => {
    dialog.removeEventListener("pointerdown", onPointerDown);
    dialog.removeEventListener("pointerup", onPointerUp);
    dialog.removeEventListener("cancel", onCancel);
  };
}

export function syncFieldAriaValidity(
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
): void {
  const isInvalid = !element.validity.valid;
  element.setAttribute("aria-invalid", isInvalid ? "true" : "false");
  element.classList.toggle("user-invalid-fallback", isInvalid);
  element.classList.toggle("user-valid-fallback", !isInvalid && Boolean(element.value));
  const errorId = element.dataset.error;
  if (!errorId) {
    return;
  }
  const existingIds = (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((token) => token && token !== errorId);
  if (isInvalid) {
    existingIds.push(errorId);
  }
  if (existingIds.length > 0) {
    element.setAttribute("aria-describedby", existingIds.join(" "));
  } else {
    element.removeAttribute("aria-describedby");
  }
}
