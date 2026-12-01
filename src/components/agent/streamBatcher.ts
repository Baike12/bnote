/**
 * Frame coalescing for the agent stream.
 *
 * The provider emits one delta per SSE chunk (often a handful of characters,
 * a hundred or more per second). Handling each delta as its own event ran the
 * whole panel update — markdown parse, KaTeX, a DOM write and a scroll
 * measurement — once per token, so a fast model outran the frame rate and the
 * reply visibly stuttered. Here the text deltas are merged within one
 * animation frame and dispatched once: the turn object still accumulates every
 * delta in arrival order (the handler appends synchronously), only the render
 * is batched, so nothing is lost and the text on screen is always the latest.
 *
 * A structural event (tool start/end, usage, the turn's end) flushes the
 * pending deltas first: they are the prefix of that event's state, and a
 * merged delta dispatched after a tool row would land behind it.
 */

import type { AgentEvent } from "@/lib/tauri";

type DeltaEvent = Extract<AgentEvent, { type: "text_delta" | "thinking_delta" }>;

/** The two events that only grow a text buffer and may be merged. */
export function isDeltaEvent(event: AgentEvent): event is DeltaEvent {
  return event.type === "text_delta" || event.type === "thinking_delta";
}

interface PendingDelta {
  sessionId: string;
  event: DeltaEvent;
}

export interface StreamBatcher {
  /** Take one backend event; deltas are merged, everything else is dispatched in order. */
  accept(sessionId: string, event: AgentEvent): void;
  /** Dispatch the merged deltas now (the frame fired, or a structural event is waiting). */
  flush(): void;
  /** Stop the pending frame and drop what it would have dispatched (the panel is gone). */
  dispose(): void;
}

/**
 * `schedule` runs `flush` on the next frame and returns a cancel handle. The
 * default uses `requestAnimationFrame`; without one (a test's node
 * environment) deltas dispatch immediately, which keeps the reducer
 * synchronous and lossless.
 */
export function createStreamBatcher(
  dispatch: (sessionId: string, event: AgentEvent) => void,
  schedule?: (flush: () => void) => number,
  cancel: (handle: number) => void = (handle) => cancelAnimationFrame(handle),
): StreamBatcher {
  let pending: PendingDelta[] = [];
  let frame: number | null = null;

  function flush(): void {
    if (frame !== null) {
      cancel(frame);
      frame = null;
    }
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    for (const item of batch) dispatch(item.sessionId, item.event);
  }

  function scheduleFrame(): void {
    if (frame !== null) return;
    if (!schedule) {
      flush();
      return;
    }
    frame = schedule(() => {
      frame = null;
      flush();
    });
  }

  return {
    accept(sessionId, event) {
      if (!isDeltaEvent(event)) {
        flush();
        dispatch(sessionId, event);
        return;
      }
      const last = pending[pending.length - 1];
      if (last && last.sessionId === sessionId && last.event.type === event.type) {
        // Same channel and same kind: the two chunks are one uninterrupted
        // burst of text, so the merged event carries both.
        last.event = { ...last.event, text: last.event.text + event.text };
      } else {
        pending.push({ sessionId, event });
      }
      scheduleFrame();
    },
    flush,
    dispose() {
      if (frame !== null) {
        cancel(frame);
        frame = null;
      }
      pending = [];
    },
  };
}
