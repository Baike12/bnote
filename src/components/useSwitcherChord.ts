import { useEffect, useRef } from "react";
import { recentCommandChord } from "@/commands/lastChord";
import { switcherRepeatDir } from "@/lib/switcher";

/**
 * Alt-tab cycling for an open switcher: pressing the chord that opened it
 * again walks the list, Shift+chord walks it back, and releasing the modifier
 * jumps to the current row — but only after at least one repeat, so the plain
 * open flow (type a query first) still works.
 *
 * The repeats belong to the open overlay, not to the command layer: while a
 * modal is open only global commands pass, and "switch to a file/session" is a
 * region key. Both switchers share this so their semantics cannot drift.
 */
export function useSwitcherChord(
  open: boolean,
  count: number,
  cycle: (dir: 1 | -1) => void,
  commit: () => void,
): void {
  // The closures change every render (they close over the current list); the
  // listeners are registered once per open and read these refs instead.
  const countRef = useRef(count);
  countRef.current = count;
  const cycleRef = useRef(cycle);
  cycleRef.current = cycle;
  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => {
    if (!open) return;
    const chord = recentCommandChord()?.key ?? null;
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    const modKey = isMac ? "Meta" : "Control";
    let cycled = false;
    const onKeyDown = (e: KeyboardEvent) => {
      // A key another window-capture handler already consumed is not a repeat:
      // with ⌘S opening the materials list, ⇧⌘S is still the global workspace
      // toggle, and the dispatcher (registered first) must win it alone.
      if (e.defaultPrevented) return;
      const dir = switcherRepeatDir(e, chord);
      if (dir === null) return;
      // Capture + stop: the global dispatcher must not also see the chord.
      e.preventDefault();
      e.stopPropagation();
      if (countRef.current === 0) return;
      cycled = true;
      cycleRef.current(dir);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== modKey && e.key !== "OS") return;
      if (!cycled) return;
      cycled = false;
      commitRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [open]);
}
