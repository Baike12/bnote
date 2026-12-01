import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import { createStreamBatcher, isDeltaEvent } from "./streamBatcher";

function manualFrames() {
  const frames = new Map<number, () => void>();
  const cancelled: number[] = [];
  let next = 1;
  return {
    schedule: (flush: () => void) => {
      const handle = next;
      next += 1;
      frames.set(handle, flush);
      return handle;
    },
    cancel: (handle: number) => {
      cancelled.push(handle);
      frames.delete(handle);
    },
    /** Paint the pending frame the way the browser would. */
    fire: () => {
      const pending = [...frames.values()];
      frames.clear();
      for (const flush of pending) flush();
    },
    pending: () => frames.size,
    cancelled,
  };
}

function harness() {
  const frames = manualFrames();
  const dispatched: [string, AgentEvent][] = [];
  const batcher = createStreamBatcher(
    (sessionId, event) => dispatched.push([sessionId, event]),
    frames.schedule,
    frames.cancel,
  );
  return { batcher, frames, dispatched };
}

describe("isDeltaEvent", () => {
  it("recognizes exactly the two text-growing events", () => {
    expect(isDeltaEvent({ type: "text_delta", text: "a" })).toBe(true);
    expect(isDeltaEvent({ type: "thinking_delta", text: "a" })).toBe(true);
    expect(isDeltaEvent({ type: "tool_start", id: "t", name: "Read", input: null })).toBe(false);
    expect(isDeltaEvent({ type: "turn_end", reason: "end_turn", items: 1 })).toBe(false);
  });
});

describe("createStreamBatcher", () => {
  it("merges a frame's consecutive text deltas into one dispatch", () => {
    const h = harness();
    h.batcher.accept("s1", { type: "text_delta", text: "流式" });
    h.batcher.accept("s1", { type: "text_delta", text: "输出" });
    h.batcher.accept("s1", { type: "text_delta", text: "很丝滑" });
    expect(h.dispatched).toEqual([]);
    expect(h.frames.pending()).toBe(1);
    h.frames.fire();
    expect(h.dispatched).toEqual([["s1", { type: "text_delta", text: "流式输出很丝滑" }]]);
  });

  it("keeps thinking and text as separate ordered dispatches", () => {
    const h = harness();
    h.batcher.accept("s1", { type: "thinking_delta", text: "想" });
    h.batcher.accept("s1", { type: "text_delta", text: "说" });
    h.batcher.accept("s1", { type: "thinking_delta", text: "完" });
    h.frames.fire();
    expect(h.dispatched.map(([, event]) => event)).toEqual([
      { type: "thinking_delta", text: "想" },
      { type: "text_delta", text: "说" },
      { type: "thinking_delta", text: "完" },
    ]);
  });

  it("never merges two sessions' deltas", () => {
    const h = harness();
    h.batcher.accept("s1", { type: "text_delta", text: "a" });
    h.batcher.accept("s2", { type: "text_delta", text: "b" });
    h.frames.fire();
    expect(h.dispatched).toEqual([
      ["s1", { type: "text_delta", text: "a" }],
      ["s2", { type: "text_delta", text: "b" }],
    ]);
  });

  it("flushes the pending deltas before a structural event", () => {
    const h = harness();
    h.batcher.accept("s1", { type: "text_delta", text: "写" });
    h.batcher.accept("s1", { type: "tool_start", id: "t1", name: "Read", input: null });
    expect(h.dispatched.map(([, event]) => event.type)).toEqual(["text_delta", "tool_start"]);
    // The frame that was scheduled for the delta is gone: nothing fires twice.
    expect(h.frames.pending()).toBe(0);
    expect(h.frames.cancelled).toHaveLength(1);
    h.frames.fire();
    expect(h.dispatched).toHaveLength(2);
  });

  it("dispatches the turn's end after the text it closes", () => {
    const h = harness();
    h.batcher.accept("s1", { type: "text_delta", text: "答案" });
    h.batcher.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    h.batcher.flush();
    expect(h.dispatched).toEqual([
      ["s1", { type: "text_delta", text: "答案" }],
      ["s1", { type: "turn_end", reason: "end_turn", items: 1 }],
    ]);
  });

  it("dispatches immediately when there is no frame clock", () => {
    const dispatched: AgentEvent[] = [];
    const batcher = createStreamBatcher((_id, event) => dispatched.push(event));
    batcher.accept("s1", { type: "text_delta", text: "a" });
    batcher.accept("s1", { type: "text_delta", text: "b" });
    // Without a frame clock every delta is its own dispatch — lossless, just
    // unbatched.
    expect(dispatched).toEqual([
      { type: "text_delta", text: "a" },
      { type: "text_delta", text: "b" },
    ]);
  });

  it("drops a pending frame on dispose (the panel is gone)", () => {
    const h = harness();
    h.batcher.accept("s1", { type: "text_delta", text: "丢弃" });
    h.batcher.dispose();
    expect(h.frames.pending()).toBe(0);
    h.frames.fire();
    expect(h.dispatched).toEqual([]);
  });

  it("dispose cancels through the default frame clock and is a no-op without a pending frame", () => {
    // A caller that supplies a scheduler but no cancel is the production
    // wiring; dispose must still cancel, and a second dispose (nothing
    // pending) must not touch the clock.
    const original = globalThis.cancelAnimationFrame;
    const cancelled: number[] = [];
    globalThis.cancelAnimationFrame = (handle: number) => {
      cancelled.push(handle);
    };
    try {
      const batcher = createStreamBatcher(
        () => {},
        () => 7,
      );
      batcher.accept("s1", { type: "text_delta", text: "x" });
      batcher.dispose();
      expect(cancelled).toEqual([7]);
      expect(() => batcher.dispose()).not.toThrow();
      expect(cancelled).toEqual([7]);
    } finally {
      if (original) globalThis.cancelAnimationFrame = original;
      else
        delete (globalThis as { cancelAnimationFrame?: (handle: number) => void })
          .cancelAnimationFrame;
    }
  });
});
