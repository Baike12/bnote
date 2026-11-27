/**
 * The transcript scroller's geometry: where a streaming turn may scroll to,
 * and how far one stream event moves the view. Pure DOM measurement, kept out
 * of the panel so the rules are readable without the component tree.
 */

/** The flex gap between transcript entries (`.agent-scroll`); the reply starts
 *  this far below the newest user message. */
const TRANSCRIPT_GAP = 12;

/**
 * The scroll cap for a streaming turn: the scrollTop that puts the reply start
 * on the shade line. Measured once per turn from the live DOM — the shade line
 * is the bottom edge of the read shade (50% of the column), the reply start is
 * the bottom of the newest user row plus the entry gap.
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
 * One stream event's auto-scroll: keep the newest content visible, but never
 * past the turn cap — at the cap the newest line sits on the shade line and
 * the view freezes; what grows below is reached by scrolling manually.
 * Never scrolls up, so a manual scroll down sticks. The position it leaves
 * behind is recorded so the scroll listener can tell the user's upward
 * scrolls (always a decrease from the last auto position) from its own.
 */
export function followTranscript(scroller: HTMLDivElement, cap: number | null): number | null {
  const target = Math.min(scroller.scrollHeight - scroller.clientHeight, cap ?? Infinity);
  if (target > scroller.scrollTop) {
    scroller.scrollTo({ top: target });
    return target;
  }
  return null;
}

/**
 * Holds the viewport still when `block` changes height above it.
 *
 * WebKit has no CSS scroll anchoring (`overflow-anchor` is Chromium-only), so a
 * diagram that renders a screen above the view announces its new height by
 * shoving every visible row down. Growth that starts above the scroller's top
 * edge is paid for in scrollTop instead: the rows the reader is looking at stay
 * put, and a reader parked at the end stays at the end.
 */
export function holdViewOverBlock(scroller: HTMLElement, block: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  let height = block.getBoundingClientRect().height;
  const observer = new ResizeObserver(() => {
    const next = block.getBoundingClientRect().height;
    const delta = next - height;
    height = next;
    if (delta === 0) return;
    if (block.getBoundingClientRect().top < scroller.getBoundingClientRect().top) {
      scroller.scrollTop += delta;
    }
  });
  observer.observe(block);
  return () => observer.disconnect();
}

/** How long the transcript must stay quiet before the landing lets go of it. */
export const LAND_QUIET_MS = 250;

/** How often the landing re-checks the content while a block is still growing. */
const PENDING_RECHECK_MS = 100;

/**
 * Land the transcript on its newest row and hold it there while the content
 * settles. Returns the stop function.
 *
 * Entering a mode with an assistant mounts the panel fresh and restores the
 * newest conversation, so the reader always starts at the end. One scroll
 * cannot do that: the rows arrive in one update and then keep growing while
 * fonts, KaTeX, code highlighting and mermaid settle, so a scroll read at the
 * first layout lands short of the tail, and a fixed timeout stops watching
 * before the last growth — the reader is dropped at an arbitrary position
 * above the newest message. The landing therefore re-pins on every row resize
 * and on every added row, and ends when the content has been quiet for
 * `quietMs` or the reader takes the view (wheel / touch / key / a drag on the
 * scrollbar); after that the streaming follow owns the scroll again.
 *
 * `ready` is the caller's answer to "can the content still grow?" — a Mermaid
 * diagram still rendering, an image still decoding. While it returns false the
 * landing keeps holding even through a quiet spell, so a block that takes
 * longer than `quietMs` is still followed instead of leaving the view stranded
 * above the newest row.
 */
export function landAtEnd(
  scroller: HTMLDivElement,
  options: { quietMs?: number; ready?: () => boolean; onStop?: () => void } = {},
): () => void {
  const { quietMs = LAND_QUIET_MS, ready, onStop } = options;
  let stopped = false;
  let quietTimer = 0;
  let rows: ResizeObserver | null = null;
  let added: MutationObserver | null = null;

  function takeOver() {
    stop();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(quietTimer);
    rows?.disconnect();
    added?.disconnect();
    scroller.removeEventListener("wheel", takeOver);
    scroller.removeEventListener("touchstart", takeOver);
    scroller.removeEventListener("keydown", takeOver);
    scroller.removeEventListener("pointerdown", takeOver);
    onStop?.();
  }

  /** Ends the landing once the content is both final and quiet. */
  const quiet = () => {
    if (stopped) return;
    if (ready && !ready()) {
      quietTimer = window.setTimeout(quiet, PENDING_RECHECK_MS);
      return;
    }
    stop();
  };

  const pin = () => {
    if (stopped) return;
    scroller.scrollTop = scroller.scrollHeight;
    window.clearTimeout(quietTimer);
    quietTimer = window.setTimeout(quiet, quietMs);
  };

  /** Observe the rows the scroller holds now: the resize of any of them is a content growth. */
  const sync = () => {
    if (!rows) return;
    rows.disconnect();
    for (const row of Array.from(scroller.children)) rows.observe(row);
  };

  if (typeof ResizeObserver !== "undefined") rows = new ResizeObserver(pin);
  if (typeof MutationObserver !== "undefined") {
    added = new MutationObserver(() => {
      sync();
      pin();
    });
    added.observe(scroller, { childList: true });
  }
  sync();
  // The reader's own gestures end the landing at once; a plain `scroll` event
  // cannot tell their scroll from ours.
  scroller.addEventListener("wheel", takeOver, { passive: true });
  scroller.addEventListener("touchstart", takeOver, { passive: true });
  scroller.addEventListener("keydown", takeOver);
  scroller.addEventListener("pointerdown", takeOver);
  pin();
  return stop;
}
