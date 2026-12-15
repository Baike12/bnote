import { useRef } from "react";

/**
 * Hover selection for keyboard-driven lists, which must follow the mouse only
 * when the mouse actually moves.
 *
 * The browser dispatches `pointermove` even when the pointer rests at the same
 * coordinates but the content under it changed: a list opening beneath the
 * cursor, or scrolling beneath it while the keyboard walks the rows,
 * re-reports the position the pointer never left. Highlighting that row steals
 * the selection from the keyboard and turns Enter into a mis-click — and a
 * first report has no earlier position to prove movement, so it is refused
 * too. Only a position that differs from the previous one counts as a real
 * move.
 */
export interface HoverTracker {
  /** Records the pointer position of the event now being dispatched. */
  observe(x: number, y: number): void;
  /** Whether the event now being dispatched moved the pointer. */
  moved(): boolean;
}

export function createHoverTracker(): HoverTracker {
  let previous: { x: number; y: number } | null = null;
  let current: { x: number; y: number } | null = null;
  return {
    observe(x, y) {
      previous = current;
      current = { x, y };
    },
    moved() {
      if (!previous || !current) return false;
      return previous.x !== current.x || previous.y !== current.y;
    },
  };
}

interface TrackerHost {
  /** One tracker for the document: the pointer is window-global, not list-local. */
  __bnoteHoverTracker?: HoverTracker;
}

/**
 * The tracker lives on the global object so a module reload (HMR) reuses the
 * one listener: a second listener would observe every move twice and turn each
 * real move into a "no movement" pair.
 */
function sharedTracker(): HoverTracker {
  const host = globalThis as unknown as TrackerHost;
  if (host.__bnoteHoverTracker) return host.__bnoteHoverTracker;
  const tracker = createHoverTracker();
  host.__bnoteHoverTracker = tracker;
  if (typeof window !== "undefined") {
    // Capture phase: the window listener is the first to see each pointermove,
    // so a row's own handler (React dispatches at the root) reads the position
    // of the event it is handling, not the one before it.
    window.addEventListener("pointermove", (e) => tracker.observe(e.clientX, e.clientY), {
      capture: true,
      passive: true,
    });
  }
  return tracker;
}

// Installed at module load, not when a list mounts: the pointer may rest
// anywhere before the first list opens, and that resting position must already
// be known so the list appearing under it is not mistaken for movement.
const tracker = sharedTracker();

/**
 * Returns a row handler for `onPointerMove`: `hover(index)` selects the row
 * only when the pointer really moved over it. The handler stays correct across
 * re-renders of `select` (the latest one is called).
 */
export function useHoverSelect(select: (index: number) => void): (index: number) => void {
  const latest = useRef(select);
  latest.current = select;
  return (index: number) => {
    if (tracker.moved()) latest.current(index);
  };
}
