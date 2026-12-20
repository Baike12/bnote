/**
 * The transcript scroller's geometry: where a streaming turn may scroll to,
 * and how far one stream event moves the view. Pure DOM measurement, kept out
 * of the panel so the rules are readable without the component tree.
 */

/** The flex gap between transcript entries (`.agent-scroll`); the reply starts
 *  this far below the newest user message. */
const TRANSCRIPT_GAP = 12;

/**
 * The scroll containers an agent reply can be rendered in: the transcript, a
 * subagent card's body, the code pane's markdown preview. A block that grows
 * after paint holds the view against the container that owns it, whichever
 * one that is.
 */
export const SCROLL_ROOT = ".agent-scroll, .agent-sub-body, .code-md-preview";

/**
 * The scroll cap for a streaming turn: the scrollTop that puts the reply start
 * on the shade line. Measured once per turn from the live DOM — the shade line
 * is the bottom edge of the read shade (1 - page step of the column, moved by
 * the 阅读 setting), the reply start is the bottom of the newest user row plus
 * the entry gap.
 */
export function measureTurnCap(scroller: HTMLDivElement): number | null {
  const shade = scroller.parentElement?.querySelector<HTMLElement>(".agent-read-shade");
  if (!shade) return null;
  const top = scroller.getBoundingClientRect().top;
  const lineY = shade.getBoundingClientRect().bottom - top;
  const rows = scroller.querySelectorAll<HTMLElement>(".agent-msg-row.is-user");
  const lastUser = rows[rows.length - 1];
  if (!lastUser) return 0;
  const replyStart =
    lastUser.getBoundingClientRect().bottom - top + scroller.scrollTop + TRANSCRIPT_GAP;
  return Math.max(0, replyStart - lineY);
}

/**
 * A scroll the app made for the reader: following the tail, restoring a place,
 * paying a measurement. Only the reader's own gestures may interrupt a diagram
 * render (see mermaidQueue), so these writes must not look like the reader
 * taking over.
 */
const programmaticAt = new WeakMap<HTMLElement, number>();
/**
 * Where each scroller was last sent on purpose, as the browser applied it
 * (clamped). A scroll event that reports exactly this position is our write
 * landing, not the reader moving — and while the content grows under it the
 * reader is still at the tail.
 */
const appliedTarget = new WeakMap<HTMLElement, number>();

export function markProgrammaticScroll(scroller: Element | null): void {
  if (scroller instanceof HTMLElement) programmaticAt.set(scroller, performance.now());
}

/**
 * The one way the transcript writes its scroll position: mark the write as the
 * app's (mermaidQueue) and remember the applied top (the follow flag's rule).
 */
export function setScrollTop(scroller: HTMLElement, top: number): void {
  markProgrammaticScroll(scroller);
  scroller.scrollTop = top;
  appliedTarget.set(scroller, scroller.scrollTop);
}

/** The top the app last scrolled to on purpose (as applied), or null. */
export function lastProgrammaticTop(scroller: Element | null): number | null {
  return scroller instanceof HTMLElement ? (appliedTarget.get(scroller) ?? null) : null;
}

/** The scroller moved because of a `markProgrammaticScroll` write just now. */
export function isProgrammaticScroll(scroller: HTMLElement, withinMs = 100): boolean {
  const at = programmaticAt.get(scroller);
  return at !== undefined && performance.now() - at <= withinMs;
}

/**
 * The follow flag after one scroll event: true when the reader is at the tail,
 * null to keep the current flag, false when the reader left it.
 *
 * A position equal to the app's last write is that write landing; the content
 * may have grown below since (the measurement of the newest row is exactly the
 * case), and the bottom moved without the reader moving — following must
 * survive it. Any other position away from the bottom is the reader's own.
 */
export function atEndAfterScroll(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  lastTarget: number | null,
): boolean | null {
  if (scrollHeight - clientHeight - scrollTop <= 2) return true;
  if (lastTarget !== null && Math.abs(scrollTop - lastTarget) <= 2) return null;
  return false;
}

/**
 * One stream event's auto-scroll: move down to the bottom or to the turn cap,
 * whichever comes first, and never up — so a manual scroll down sticks.
 */
export function followTranscript(scroller: HTMLDivElement, cap: number | null): number | null {
  const target = Math.min(scroller.scrollHeight - scroller.clientHeight, cap ?? Infinity);
  if (target > scroller.scrollTop) {
    setScrollTop(scroller, target);
    return target;
  }
  return null;
}

/**
 * Holds the reader's anchor still when `block` changes height.
 *
 * The transcript is its own scroll anchoring (`overflow-anchor: none`): the
 * anchor is the content at the scroller's top edge, and a height change is
 * paid in scrollTop **only when it happened above that anchor** — the element
 * grew at its bottom, so an old bottom at or above the top edge shifted every
 * row the reader can see by exactly `delta`. A change that reaches below the
 * top edge moved nothing the anchor sits on: the block's own content is what
 * the reader is looking at, and paying it would drag the view by the block's
 * whole height. That is the html-preview case: a frame that reports its size
 * after paint while it fills the viewport moved the panel thousands of pixels
 * and every scroll fought it back (2026-12-10).
 *
 * The transcript's virtualizer pays the growth of a **unit** whose old bottom
 * sat above the same edge (see Transcript's resize observer). A block inside
 * such a unit must not pay it again: the two observers would scroll by the
 * difference twice. The unit's top is fixed, so "entirely above before" is its
 * current bottom minus this growth compared with the scroller's top edge.
 * Blocks in a unit that straddles the edge are still paid here, since the unit
 * observer leaves those alone.
 */
/** Blocks whose height a `holdViewOverBlock` observer already pays. */
const observedBlocks = new WeakSet<Element>();

/** Whether an ancestor of `block` (up to the scroller) is paid as a whole. */
function hasObservedAncestor(block: HTMLElement, scroller: HTMLElement): boolean {
  for (let el = block.parentElement; el !== null && el !== scroller; el = el.parentElement) {
    if (observedBlocks.has(el)) return true;
  }
  return false;
}

export function holdViewOverBlock(scroller: HTMLElement, block: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  observedBlocks.add(block);
  let height = block.getBoundingClientRect().height;
  const observer = new ResizeObserver(() => {
    const next = block.getBoundingClientRect().height;
    const delta = next - height;
    height = next;
    if (delta === 0) return;
    // A section that contains a block pays the block's change as part of its
    // own height; paying both would scroll by the delta twice. The outermost
    // observed block owns the change. (A child component's effect registers
    // before its parent's, so the set, not the registration order, decides.)
    if (hasObservedAncestor(block, scroller)) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    // The block's old bottom (its measured top is fixed; only the height moved)
    // decides whether the reader's anchor moved. At or below the top edge, the
    // anchor sits on the block or above it and did not move; pay nothing.
    if (block.getBoundingClientRect().bottom - delta > scrollerTop) return;
    const unit = block.closest(".agent-unit");
    if (unit !== null && unit.getBoundingClientRect().bottom - delta <= scrollerTop) return;
    setScrollTop(scroller, scroller.scrollTop + delta);
  });
  observer.observe(block);
  return () => {
    observer.disconnect();
    observedBlocks.delete(block);
  };
}
