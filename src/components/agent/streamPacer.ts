/**
 * The display clock of the agent stream.
 *
 * The panel used to paint whatever the network had delivered: a provider
 * chunk of thirty characters was painted as one thirty-character jump, and a
 * burst of chunks that arrived in one JS task became one big block. Merging
 * deltas within a frame (the old batcher) cannot split a chunk that is already
 * in hand, so the paint granularity stayed equal to the network arrival
 * granularity — the reason the earlier "batch per frame" fix did not feel
 * smooth.
 *
 * This module decouples the two rates. Network events are accepted at full
 * speed into a per-session ordered queue; one animation frame at a time
 * reveals a prefix of the queued text. The reducer (the single writer of the
 * conversation) therefore only ever sees revealed text, and a structural
 * event waits behind the text that precedes it.
 *
 * The reveal step is `backlog * dt / catchupMs`: the lag behind the network
 * decays with a ~120 ms time constant, so the text trails the network by that
 * order of magnitude and a burst is spread over several frames instead of
 * dumped in one paint. A queued structural event also gets a linear floor that
 * finishes by its 200 ms deadline, so the end of a turn does not jump.
 *
 * Ordering contract: a delta of the other channel (thinking ↔ text) starts a
 * new segment; a structural event is a barrier, and the text in front of it is
 * revealed completely before it is dispatched. `turn_end` is a barrier like
 * any other, except that the deadline forces the remaining tail out so the
 * busy state and the footer cannot be held back indefinitely.
 */

import type { AgentEvent } from "@/lib/tauri";
import { perfEnd, perfFields, perfStart } from "@/perf/trace";

type DeltaEvent = Extract<AgentEvent, { type: "text_delta" | "thinking_delta" }>;
type DeltaChannel = "text" | "thinking";

/** The two events that only grow a text buffer and may be merged. */
export function isDeltaEvent(event: AgentEvent): event is DeltaEvent {
  return event.type === "text_delta" || event.type === "thinking_delta";
}

/** RequestAnimationFrame's cadence; also the first frame's assumed dt. */
const FRAME_MS = 16;
/** A frame gap (a long task, a background tab) must not dump the whole backlog. */
const MAX_DT_MS = 64;
const MIN_DT_MS = 8;
const DEFAULT_CATCHUP_MS = 120;
const DEFAULT_DRAIN_CAP_MS = 200;

/**
 * Events that must not wait behind text: a pending permission/question is a
 * card the user has to answer, and `subagent_start` creates the child
 * session's `Conv` (its deltas arrive under their own session id and would be
 * dropped while the row is still queued). They bypass the queue without
 * flushing it: none of them depends on the text prefix, and flushing would
 * paint a whole chunk at the one moment the reader is watching a reply.
 *
 * `user_message` is deliberately not immediate: the reducer splits the turn at
 * it (closing the draft above and starting the next segment below), so it must
 * stay behind every delta that precedes it — a queued message delivered right
 * after `turn_end` would otherwise jump ahead of the still-paced tail of the
 * previous answer and cut that paragraph in half.
 */
const IMMEDIATE_EVENTS: ReadonlySet<AgentEvent["type"]> = new Set<AgentEvent["type"]>([
  "error",
  "permission_request",
  "question",
  "permission_resolved",
  "question_resolved",
  "origin_changed",
  "subagent_start",
]);

/**
 * The one immediate event that *does* depend on the text prefix: the reducer
 * commits the turn with an error, so every character of that turn must reach
 * it first. Its own session is flushed; other sessions keep pacing.
 */
const FLUSH_FIRST_EVENTS: ReadonlySet<AgentEvent["type"]> = new Set<AgentEvent["type"]>(["error"]);

interface DeltaItem {
  kind: "delta";
  channel: DeltaChannel;
  text: string;
  /** How much of `text` the reducer has already seen. */
  sent: number;
}

interface EventItem {
  kind: "event";
  event: AgentEvent;
  /** When the event was accepted; its drain cap is measured from here. */
  at: number;
}

type QueueItem = DeltaItem | EventItem;

export interface StreamPacerOpts {
  /** Run `frame` on the next frame; defaults to requestAnimationFrame. */
  schedule?: (frame: (time: number) => void) => number;
  cancel?: (handle: number) => void;
  now?: () => number;
  /** The time constant of the reveal lag. */
  catchupMs?: number;
  /** How long a structural event may wait for the text in front of it. */
  drainCapMs?: number;
}

export interface StreamPacer {
  /** Take one backend event; deltas are queued, structural events are ordered. */
  accept(sessionId: string, event: AgentEvent): void;
  /** Cut a session's branch away (edit-and-resend): drop what it has not shown. */
  dropSession(sessionId: string): void;
  /** Reveal everything now (the frame clock is gone, or a caller needs the tail). */
  flush(): void;
  /** Stop the clock and drop what it would have shown (the panel is gone). */
  dispose(): void;
}

const REVEAL_FIELDS = perfFields("revealed", "backlog");

/**
 * How much of `text` starting at `sent` may be revealed without tearing a
 * UTF-16 surrogate pair. A step of one always takes the whole pair so the
 * reveal can never stall on an emoji.
 */
export function safeTake(text: string, sent: number, take: number): number {
  const end = sent + take;
  if (end >= text.length) return take;
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  const pair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  if (!pair) return take;
  return take === 1 ? Math.min(2, text.length - sent) : take - 1;
}

function deltaEvent(channel: DeltaChannel, text: string): DeltaEvent {
  return channel === "text" ? { type: "text_delta", text } : { type: "thinking_delta", text };
}

/**
 * `schedule` runs `frame` on the next frame and returns a cancel handle. The
 * default uses `requestAnimationFrame`; without one (a test's node
 * environment) events dispatch immediately, which keeps the reducer
 * synchronous and lossless.
 */
export function createStreamPacer(
  dispatch: (sessionId: string, event: AgentEvent) => void,
  opts: StreamPacerOpts = {},
): StreamPacer {
  const schedule = opts.schedule;
  const cancel = opts.cancel ?? ((handle) => cancelAnimationFrame(handle));
  const now = opts.now ?? (() => performance.now());
  const catchupMs = Math.max(1, opts.catchupMs ?? DEFAULT_CATCHUP_MS);
  const drainCapMs = Math.max(0, opts.drainCapMs ?? DEFAULT_DRAIN_CAP_MS);

  /** sessionId -> its ordered queue. Single writer: this module. */
  const queues = new Map<string, QueueItem[]>();
  let frame: number | null = null;
  /** 0 means "no frame has run yet" (the next dt is one frame). */
  let lastTime = 0;

  function queueFor(sessionId: string): QueueItem[] {
    let items = queues.get(sessionId);
    if (items === undefined) {
      items = [];
      queues.set(sessionId, items);
    }
    return items;
  }

  /** Dispatch the queue's structural events that no longer have text in front. */
  function drainEvents(sessionId: string, items: QueueItem[]): void {
    while (items.length > 0 && items[0].kind === "event") {
      const item = items.shift();
      if (item !== undefined && item.kind === "event") dispatch(sessionId, item.event);
    }
  }

  /**
   * How many characters this frame reveals. Without a barrier it is the
   * exponential catch-up step. A queued barrier also gets a linear floor that
   * finishes by its drain deadline, so the last frames stay smooth instead of
   * dumping the whole tail at the cap.
   */
  function revealStep(
    backlog: number,
    dt: number,
    time: number,
    barrier: QueueItem | undefined,
  ): number {
    const exponential = Math.max(1, Math.ceil((backlog * dt) / catchupMs));
    if (barrier === undefined || barrier.kind !== "event") return exponential;
    const remainingMs = barrier.at + drainCapMs - time;
    if (remainingMs <= 0) return backlog;
    const remainingFrames = Math.max(1, Math.floor(remainingMs / dt));
    return Math.max(exponential, Math.ceil(backlog / remainingFrames));
  }

  /**
   * Reveal one frame's worth of one session. Returns the characters shown and
   * the run's backlog for the trace.
   */
  function advance(
    sessionId: string,
    items: QueueItem[],
    time: number,
    dt: number,
  ): { revealed: number; backlog: number } {
    let revealed = 0;
    let backlog = 0;
    while (items.length > 0) {
      if (items[0].kind === "event") {
        drainEvents(sessionId, items);
        return { revealed, backlog };
      }
      // The contiguous delta run at the head: an event behind it is a barrier.
      let runEnd = 0;
      let runBacklog = 0;
      while (runEnd < items.length) {
        const item = items[runEnd];
        if (item.kind !== "delta") break;
        runBacklog += item.text.length - item.sent;
        runEnd += 1;
      }
      if (runBacklog === 0) {
        items.splice(0, runEnd);
        continue;
      }
      backlog += runBacklog;
      const barrier = items[runEnd];
      const step = revealStep(runBacklog, dt, time, barrier);
      let remaining = step;
      for (let i = 0; i < runEnd && remaining > 0; i += 1) {
        // The scan above proved every item before runEnd is a delta. None of
        // them is drained either: this loop is the only writer of `sent`, and
        // the head segment is shifted out the moment it is — so each one has
        // at least one character left, which is what keeps `take` positive.
        const item = items[i] as DeltaItem;
        const take = safeTake(
          item.text,
          item.sent,
          Math.min(item.text.length - item.sent, remaining),
        );
        const chunk = item.text.slice(item.sent, item.sent + take);
        item.sent += take;
        remaining -= take;
        revealed += take;
        dispatch(sessionId, deltaEvent(item.channel, chunk));
      }
      // A drained segment leaves the queue before the next one is considered.
      while (items.length > 0) {
        const head = items[0];
        if (head.kind !== "delta" || head.sent < head.text.length) break;
        items.shift();
      }
      if (remaining > 0) {
        // The budget outlived the run: its barrier (if any) can go now.
        drainEvents(sessionId, items);
        return { revealed, backlog };
      }
      // A partial step ends the frame; a fully drained run falls through to
      // dispatch its barrier in this same frame.
      const next = items[0];
      if (next !== undefined && next.kind === "delta") return { revealed, backlog };
    }
    return { revealed, backlog };
  }

  function runFrame(time: number): void {
    const start = perfStart();
    const dt =
      lastTime === 0 ? FRAME_MS : Math.min(MAX_DT_MS, Math.max(MIN_DT_MS, time - lastTime));
    lastTime = time;
    let revealed = 0;
    let backlog = 0;
    for (const [sessionId, items] of queues) {
      const result = advance(sessionId, items, time, dt);
      revealed += result.revealed;
      backlog += result.backlog;
      if (items.length === 0) queues.delete(sessionId);
    }
    perfEnd(start, "agent.stream.reveal", REVEAL_FIELDS, revealed, backlog);
    if (queues.size === 0) {
      lastTime = 0;
      return;
    }
    scheduleFrame();
  }

  function scheduleFrame(): void {
    if (frame !== null || queues.size === 0) return;
    if (schedule === undefined) {
      flushAll();
      return;
    }
    frame = schedule((time) => {
      frame = null;
      runFrame(time);
    });
  }

  /** Dispatch one session's queue in order and empty it. */
  function dispatchItems(sessionId: string, items: QueueItem[]): void {
    for (const item of items) {
      if (item.kind === "delta") {
        const chunk = item.text.slice(item.sent);
        item.sent = item.text.length;
        if (chunk) dispatch(sessionId, deltaEvent(item.channel, chunk));
      } else {
        dispatch(sessionId, item.event);
      }
    }
    items.length = 0;
  }

  /** Reveal one session now; other sessions keep their own pace. */
  function flushSession(sessionId: string): void {
    const items = queues.get(sessionId);
    if (items === undefined) return;
    dispatchItems(sessionId, items);
    queues.delete(sessionId);
    if (queues.size === 0 && frame !== null) {
      cancel(frame);
      frame = null;
      lastTime = 0;
    }
  }

  function flushAll(): void {
    if (frame !== null) {
      cancel(frame);
      frame = null;
    }
    for (const [sessionId, items] of queues) dispatchItems(sessionId, items);
    queues.clear();
    lastTime = 0;
  }

  return {
    accept(sessionId, event) {
      if (isDeltaEvent(event)) {
        if (event.text === "") return;
        const items = queueFor(sessionId);
        const channel: DeltaChannel = event.type === "text_delta" ? "text" : "thinking";
        const tail = items[items.length - 1];
        if (tail !== undefined && tail.kind === "delta" && tail.channel === channel) {
          tail.text += event.text;
        } else {
          items.push({ kind: "delta", channel, text: event.text, sent: 0 });
        }
        scheduleFrame();
        return;
      }
      if (IMMEDIATE_EVENTS.has(event.type)) {
        // Only an error depends on the text prefix (the reducer commits the
        // turn with it); the other immediate events touch no transcript text
        // and can go straight through without painting a chunk.
        if (FLUSH_FIRST_EVENTS.has(event.type)) flushSession(sessionId);
        dispatch(sessionId, event);
        return;
      }
      const items = queues.get(sessionId);
      if (items === undefined || items.length === 0) {
        if (items !== undefined) queues.delete(sessionId);
        dispatch(sessionId, event);
        return;
      }
      items.push({ kind: "event", event, at: now() });
      scheduleFrame();
    },
    dropSession(sessionId) {
      if (!queues.delete(sessionId)) return;
      if (queues.size === 0 && frame !== null) {
        cancel(frame);
        frame = null;
        lastTime = 0;
      }
    },
    flush: flushAll,
    dispose() {
      if (frame !== null) {
        cancel(frame);
        frame = null;
      }
      queues.clear();
      lastTime = 0;
    },
  };
}
