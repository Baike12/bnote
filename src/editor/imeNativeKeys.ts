/**
 * The page half of native raw key capture (see src-tauri/src/ime_keys.rs):
 * the monitor consumes plain keys while the writing source stays active and
 * calls `window.__bnoteNativeKey(payload)`. Here the key becomes a real DOM
 * KeyboardEvent on the focused element — so the vim engine and the composer's
 * key routing run unchanged — and printable characters no handler took get the
 * editing step synthetic events lack.
 *
 * Kept apart from imeSwitch.ts: this half is pure DOM dispatch, the switch
 * half owns the input-source intents.
 */

/** A native key forwarded by the capture monitor. */
export interface NativeKeyPayload {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
}

/** The DOM shape of the inputs that own their own text editing. */
export interface LineInput extends Element {
  readOnly: boolean;
  disabled: boolean;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  setRangeText(
    replacement: string,
    start?: number,
    end?: number,
    selectionMode?: SelectionMode,
  ): void;
}

export function activeElement(): Element | null {
  if (typeof document === "undefined") return null;
  return document.activeElement as Element | null;
}

export function isLineInput(active: Element | null): active is LineInput {
  const tag = active?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA";
}

/** Reconciles capture and source after a key moved the focus (a vim command
 *  opening its prompt input): installed by imeSwitch, which owns the intents. */
let onFocusChanged: (() => void) | null = null;

/** A native key forwarded by the capture monitor: dispatch it on the focused
 *  element as a real DOM KeyboardEvent, and let the browser's editing pipeline
 *  have printable characters no handler took (synthetic events have no default
 *  action of their own). */
export function dispatchNativeKey(payload: NativeKeyPayload): void {
  const target = activeElement();
  if (!target || typeof target.dispatchEvent !== "function") return;
  const event = new KeyboardEvent("keydown", {
    key: payload.key,
    bubbles: true,
    cancelable: true,
    composed: true,
    shiftKey: payload.shiftKey === true,
    ctrlKey: payload.ctrlKey === true,
    altKey: payload.altKey === true,
    metaKey: payload.metaKey === true,
    repeat: payload.repeat === true,
  });
  target.dispatchEvent(event);
  if (!event.defaultPrevented && !payload.ctrlKey && !payload.altKey && !payload.metaKey) {
    if (payload.key.length === 1) insertPrintable(target, payload.key);
  }
  // A vim command can move focus into its prompt input during the dispatch;
  // reconcile capture/source immediately instead of waiting for a DOM focus
  // event round trip through the next task.
  if (activeElement() !== target) onFocusChanged?.();
}

function insertPrintable(target: Element, text: string): void {
  if (isLineInput(target)) {
    if (target.readOnly || target.disabled) return;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    target.setRangeText(text, start, end, "end");
    target.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  if (typeof document.execCommand === "function") {
    document.execCommand("insertText", false, text);
  }
}

/** Installs the global the native monitor calls by name (it evaluates JS
 *  directly on the page, no event emitter) and the focus listeners that
 *  reconcile capture before the next key. */
export function installNativeKeyBridge(hooks: {
  onFocusChanged: () => void;
  resetCapture: () => void;
}): void {
  onFocusChanged = hooks.onFocusChanged;
  if (typeof window === "undefined" || typeof document === "undefined") return;
  (window as Window & { __bnoteNativeKey?: typeof dispatchNativeKey }).__bnoteNativeKey =
    dispatchNativeKey;
  // A freshly loaded page starts with capture off: the native flag belongs to
  // the previous page and would otherwise keep consuming keys after a reload.
  hooks.resetCapture();
  if (typeof document.addEventListener !== "function") return;
  // Focus leaving the editor content (a vim dialog input, a modal input, a
  // button, the file tree or the window body) must turn capture off — or hand
  // the keys back to the page — before the next key.
  document.addEventListener("focusin", () => hooks.onFocusChanged());
  document.addEventListener("focusout", () => hooks.onFocusChanged());
}
