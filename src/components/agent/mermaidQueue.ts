import { isProgrammaticScroll } from "./panelScroll";

/**
 * When and how a Mermaid diagram may render.
 *
 * `mermaid.render` costs about 45 ms of main thread (measured: 34 diagrams,
 * 1.6 s), and the transcript starts diagrams 800 px outside the viewport. A
 * render that lands while the reader is scrolling is a dropped frame, so the
 * render waits for a short pause in that scroller. The queue then runs the
 * renders one at a time: a burst of diagrams entering the window together
 * would otherwise pile their 45 ms tasks into one frame.
 */

/** How long a scroller must be quiet before a diagram render starts. */
export const SCROLL_IDLE_MS = 120;

interface IdleWait {
  timer: number;
  waiters: Array<() => void>;
}

/**
 * One pending wait per scroller: a diagram-heavy session can leave dozens of
 * them waiting, and a listener each would turn every scroll event into dozens
 * of timer resets.
 */
const idleWaits = new WeakMap<HTMLElement, IdleWait>();

/** Resolves once `scroller` has not scrolled for `SCROLL_IDLE_MS`. */
export function whenScrollIdle(scroller: Element | null, idleMs = SCROLL_IDLE_MS): Promise<void> {
  if (!(scroller instanceof HTMLElement)) return Promise.resolve();
  return new Promise((resolve) => {
    let wait = idleWaits.get(scroller);
    if (wait === undefined) {
      const entry: IdleWait = { timer: 0, waiters: [] };
      const settle = (): void => {
        window.clearTimeout(entry.timer);
        scroller.removeEventListener("scroll", bump);
        idleWaits.delete(scroller);
        const waiting = entry.waiters;
        entry.waiters = [];
        for (const done of waiting) done();
      };
      const bump = (): void => {
        // A tail-following reply scrolls on every chunk; that is the app
        // keeping the newest row visible, not the reader leaving. Treating it
        // as scrolling would starve the diagram for the whole turn.
        if (isProgrammaticScroll(scroller)) return;
        window.clearTimeout(entry.timer);
        entry.timer = window.setTimeout(settle, idleMs);
      };
      scroller.addEventListener("scroll", bump, { passive: true });
      entry.timer = window.setTimeout(settle, idleMs);
      idleWaits.set(scroller, entry);
      wait = entry;
    }
    wait.waiters.push(resolve);
  });
}

let chain: Promise<void> = Promise.resolve();

/** A render that never settles must not block every diagram behind it. */
export const RENDER_TIMEOUT_MS = 15000;

/**
 * Adds `job` behind every diagram render already queued. A rejected or hung
 * job never blocks the ones behind it; the caller still sees its own failure.
 */
export function enqueueMermaidRender(
  job: () => Promise<void>,
  timeoutMs = RENDER_TIMEOUT_MS,
): Promise<void> {
  const run = chain.then(() => withTimeout(job(), timeoutMs));
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function withTimeout(job: Promise<void>, timeoutMs: number): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return job;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([job, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
