import { api } from "@/lib/tauri";

/** The cursors a pointer gesture can lock (see `lockGestureCursor`). */
export type GestureCursor =
  | "col-resize"
  | "row-resize"
  | "ew-resize"
  | "ns-resize"
  | "nwse-resize"
  | "nesw-resize"
  | "grabbing"
  | "crosshair";

/**
 * The cursor an active pointer gesture shows, regardless of what sits under
 * the pointer.
 *
 * A gesture (a divider drag, a crop, a pan, a window resize) owns the pointer:
 * the shape belongs to the gesture, not to the element the drag happens to
 * cross. CSS cannot express that by inheritance — a descendant's own `cursor`
 * always beats the ancestor's — so a resize cursor put on the layout flips to
 * text over the editor and to a hand over a button. The lock is one root
 * attribute turned into `* { cursor: X !important }` by `styles/cursor.css`,
 * the same construct VS Code's sashes use during a drag.
 *
 * Locks nest (a sash inside a moving dialog). The last one wins; releasing it
 * restores the previous one, and a release removes exactly its own lock, so a
 * stale release cannot clear a newer gesture.
 */
interface Lock {
  cursor: GestureCursor;
}

const locks: Lock[] = [];
/** The cursor the last `apply` painted; a release must not repaint the DOM. */
let painted: GestureCursor | null = null;

/** Locks the gesture cursor; the returned function releases exactly this lock. */
export function lockGestureCursor(cursor: GestureCursor): () => void {
  const lock: Lock = { cursor };
  locks.push(lock);
  apply();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    locks.splice(locks.indexOf(lock), 1);
    apply();
  };
}

function apply(): void {
  const root = document.documentElement;
  const top = locks.length > 0 ? locks[locks.length - 1].cursor : null;
  if (top === painted) return;
  painted = top;
  if (top !== null) {
    root.setAttribute("data-gesture-cursor", "");
    root.style.setProperty("--gesture-cursor", top);
    return;
  }
  root.removeAttribute("data-gesture-cursor");
  root.style.removeProperty("--gesture-cursor");
  // The pointer did not move when the gesture ended: without a hit test the
  // last gesture shape stays until the next move. The platform owns that
  // request (see the native cursor module); a browser tab has no native layer.
  // A failed refresh only delays the shape to the next move, so it is not
  // surfaced as an error.
  void api.refreshPointerCursor().catch(() => {});
}
