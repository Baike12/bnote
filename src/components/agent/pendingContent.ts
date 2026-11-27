/**
 * Blocks that mount before their final height is known: a Mermaid diagram is
 * still rendering, a pasted image is still decoding.
 *
 * A transcript is unveiled only when this registry is empty. Without it the
 * landing has to follow every growth of a restored transcript — a session with
 * a few dozen diagrams is pinned thirty-odd times while they render, which the
 * reader sees as the panel scrolling by itself. The registry turns "the layout
 * is final" into a fact the panel waits on, instead of a timeout guess.
 */

/** How many blocks are still growing. */
let open = 0;

/**
 * Registers one async block. The returned release is idempotent: a component
 * may call it from both its cleanup and the moment its content lands.
 */
export function beginPendingContent(): () => void {
  open += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    open -= 1;
  };
}

/** Whether every registered block has reached its final height. */
export function contentPending(): boolean {
  return open > 0;
}
