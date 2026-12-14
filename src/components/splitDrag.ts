import type { PointerEvent as ReactPointerEvent } from "react";
import { lockGestureCursor } from "@/lib/gestureCursor";

export interface SplitDragOptions {
  /** pointerdown on the divider (the drag origin and the handle element). */
  event: ReactPointerEvent<HTMLElement>;
  /** Layout container (size reference and the CSS variable target). */
  host: HTMLElement | null;
  /** CSS variables this drag is allowed to write. */
  variables: string[];
  /** Comparison base at pointerup (the preference value stored in settings). */
  stored: Record<string, number>;
  /** Turns "pointer offset from the press point" into the variable values to write. */
  compute: (delta: number) => Record<string, number>;
  /** Commit the preference once the pointer is up and a value actually changed. */
  commit: (values: Record<string, number>) => void;
  /** Called after each pointer move (consumers such as a child webview that must re-report its bounds). */
  onMove?: () => void;
  /**
   * Restores the split's default. Fires only on a double-click made of two
   * taps (presses whose pointer did not travel) on the same handle — see
   * `TAP_SLOP`: the browser synthesizes `click` after every drag, and the OS
   * counts a second press near the first one as a double-click even when both
   * gestures were drags, so the native `dblclick` alone would reset the split
   * at the end of a drag ("adjust then bounce back").
   */
  onReset?: () => void;
  /**
   * Drag axis: `"x"` (default) for column widths, `"y"` for row heights such
   * as the terminal drawer. `compute` receives the offset along that axis.
   */
  axis?: "x" | "y";
}

/**
 * Pointer travel (px) under which a press is a tap, not a drag. A real click
 * moves the pointer only by hand jitter; a drag moves it to change the width.
 */
const TAP_SLOP = 3;

interface DividerClicks {
  /** Whether each of the last completed gestures on this handle moved (> TAP_SLOP), oldest first. */
  moved: boolean[];
  reset: (() => void) | undefined;
}

/**
 * Per-handle click-chain state. It lives on the handle (weakly) because the
 * pair of gestures the browser counts as one double-click spans two
 * `startSplitDrag` calls.
 */
const dividerClicks = new WeakMap<HTMLElement, DividerClicks>();

function dividerClickState(handle: HTMLElement): DividerClicks {
  const existing = dividerClicks.get(handle);
  if (existing) return existing;
  const state: DividerClicks = { moved: [], reset: undefined };
  dividerClicks.set(handle, state);
  handle.addEventListener("dblclick", () => {
    const pair = state.moved.slice(-2);
    // Both presses must have been taps: a drag breaks the click chain, so a
    // drag that the OS counted as the second click never resets the split.
    if (pair.length === 2 && !pair[0] && !pair[1]) state.reset?.();
  });
  return state;
}

/**
 * Shared skeleton for divider drags: the study mode columns, the project view
 * columns (widths) and the code pane's terminal drawer (height).
 *
 * While the pointer moves we only write CSS variables, never setState: the
 * panes hold CodeMirror instances and a 60 Hz re-render is far too expensive;
 * the preference is committed once, on pointerup. The drag is computed from the
 * **offset**: the origin is where the divider currently sits, so grabbing it
 * 4 px off does not make it jump.
 *
 * The write and the `onMove` report run **once per frame**, not once per
 * pointer event: consumers measure the new geometry, and a measure is a forced
 * layout of the whole layout (see the paint step below).
 */
export function startSplitDrag({
  event,
  host,
  variables,
  stored,
  compute,
  commit,
  onMove,
  onReset,
  axis = "x",
}: SplitDragOptions): void {
  if (!host) return;
  const hostRect = host.getBoundingClientRect();
  // A collapsed host cannot be measured: the drag would divide by nothing.
  if ((axis === "y" ? hostRect.height : hostRect.width) <= 0) return;
  // No preventDefault here: it would suppress the compatibility mouse events,
  // so the browser never synthesizes click/dblclick — the invest divider's
  // double-click reset (E2E investLayout) silently died that way. Text
  // selection from the handle is prevented by CSS (`user-select: none` on the
  // resizer classes), not by swallowing the event chain.

  const handle = event.currentTarget;
  const clickState = onReset ? dividerClickState(handle) : null;
  if (clickState) clickState.reset = onReset;
  const downX = event.clientX;
  const downY = event.clientY;
  let moved = false;
  handle.classList.add("dragging");
  // The pointer no longer decides the shape: every element it crosses during
  // the drag shows the axis cursor (see lib/gestureCursor).
  const releaseCursor = lockGestureCursor(axis === "y" ? "row-resize" : "col-resize");
  // The pointer listeners live on window (not the 8 px handle), so a fast move or leaving the window does not lose the drag.
  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    // No active pointer (synthetic event / pointerless input)
  }

  const startPos = axis === "y" ? event.clientY : event.clientX;
  /** The values the last painted frame wrote (what pointerup commits). */
  let latest: Record<string, number> | null = null;
  /** The values of pointer moves the next frame has not painted yet. */
  let pending: Record<string, number> | null = null;
  let frame = 0;

  const write = (values: Record<string, number>) => {
    for (const [name, value] of Object.entries(values)) {
      host.style.setProperty(name, `${value}px`);
    }
  };

  // A pointermove is not a frame boundary: a 120 Hz display or a high-rate
  // mouse delivers several moves per frame, and the consumers of `onMove`
  // measure the new geometry right after the write — doing that per event
  // forces a synchronous layout of the whole three-column app several times
  // per frame, and the pointer handler itself stalls behind it. Record the
  // offset here (O(1)) and write + report at most once per frame; the layout
  // then runs exactly once per frame, on its own frame.
  const paint = () => {
    frame = 0;
    const values = pending;
    pending = null;
    if (!values) return;
    latest = values;
    write(values);
    onMove?.();
  };

  const onPointerMove = (move: PointerEvent) => {
    // The release can happen where no `pointerup` reaches this window (the
    // button let go outside it, the app deactivated mid-drag). The next move
    // carries the button state; one with no button down is that release. The
    // drag must end there, otherwise the handle keeps `dragging` — and with it
    // the layout's cursor and selection lock — long after the gesture.
    if (move.buttons === 0) {
      onPointerUp();
      return;
    }
    if (Math.hypot(move.clientX - downX, move.clientY - downY) > TAP_SLOP) moved = true;
    const delta = (axis === "y" ? move.clientY : move.clientX) - startPos;
    pending = compute(delta);
    if (frame === 0) frame = requestAnimationFrame(paint);
  };

  /** Runs exactly once: the move that reveals a missed release and the real
   *  `pointerup` can land in either order, and the commit must not repeat. */
  let finished = false;
  const onPointerUp = () => {
    if (finished) return;
    finished = true;
    if (clickState) {
      clickState.moved.push(moved);
      if (clickState.moved.length > 2) clickState.moved.shift();
    }
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    window.removeEventListener("blur", onPointerUp);
    if (frame !== 0) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    // A move that arrived after the last painted frame belongs to the drag:
    // commit the pointer's final position, not the last frame's.
    if (pending) {
      latest = pending;
      pending = null;
    }
    handle.classList.remove("dragging");
    releaseCursor();
    const done = latest;
    if (!done) return;
    // The pointer's final position is a geometry of its own: paint it and let
    // the consumers report it, so a child webview does not stay at the last
    // frame's bounds when the drag ends between two frames.
    write(done);
    onMove?.();
    if (variables.some((name) => done[name] !== stored[name])) {
      // The preference now holds exactly these values; writing them keeps the
      // DOM in sync until React re-renders with the committed width.
      commit(done);
    } else {
      // A click (or a drag that ended where it started) is not a new
      // preference: put the stored values back, the drag's display values
      // (clamped by CSS in a narrow window) must not stick.
      for (const name of variables) host.style.setProperty(name, `${stored[name]}px`);
    }
  };

  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  // Losing focus ends the gesture; otherwise the whole-window cursor lock
  // would outlive it (see lib/gestureCursor).
  window.addEventListener("blur", onPointerUp);
}
