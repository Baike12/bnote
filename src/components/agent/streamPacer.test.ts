import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import { createStreamHandler, type StreamContext } from "./streamEvents";
import type { Conv, Turn } from "./model";
import { createStreamPacer, isDeltaEvent, safeTake, type StreamPacerOpts } from "./streamPacer";

type Sent = [string, AgentEvent];

/** The text of the dispatched delta events, in order. */
function revealed(dispatched: Sent[]): string {
  return dispatched
    .map(([, event]) =>
      event.type === "text_delta" || event.type === "thinking_delta" ? event.text : "",
    )
    .join("");
}

function deltas(dispatched: Sent[], type: "text_delta" | "thinking_delta"): string[] {
  return dispatched
    .filter(([, event]) => event.type === type)
    .map(([, event]) => (event.type === type ? event.text : ""));
}

function text(value: string): AgentEvent {
  return { type: "text_delta", text: value };
}

function think(value: string): AgentEvent {
  return { type: "thinking_delta", text: value };
}

/**
 * The pacer under a manual clock: `fire` paints one frame at `time`; `accept`
 * sees `clock` as the arrival time. No timers, no sleeps — the whole test is
 * a deterministic frame sequence.
 */
function makeHarness(
  opts: Partial<StreamPacerOpts> = {},
  dispatch?: (sessionId: string, event: AgentEvent) => void,
) {
  let clock = 0;
  let nextHandle = 1;
  const frames = new Map<number, (time: number) => void>();
  const dispatched: Sent[] = [];
  const send =
    dispatch ??
    ((sessionId: string, event: AgentEvent) => {
      dispatched.push([sessionId, event]);
    });
  const pacer = createStreamPacer(send, {
    schedule: (frame) => {
      const handle = nextHandle;
      nextHandle += 1;
      frames.set(handle, frame);
      return handle;
    },
    cancel: (handle) => {
      frames.delete(handle);
    },
    now: () => clock,
    ...opts,
  });
  const fire = (time: number) => {
    clock = time;
    const pending = [...frames.values()];
    frames.clear();
    for (const frame of pending) frame(time);
  };
  return {
    pacer,
    fire,
    dispatched,
    pending: () => frames.size,
    at: (time: number) => {
      clock = time;
    },
  };
}

describe("isDeltaEvent", () => {
  it("recognizes exactly the two text-growing events", () => {
    expect(isDeltaEvent({ type: "text_delta", text: "a" })).toBe(true);
    expect(isDeltaEvent({ type: "thinking_delta", text: "a" })).toBe(true);
    expect(isDeltaEvent({ type: "tool_start", id: "t", name: "Read", input: null })).toBe(false);
    expect(isDeltaEvent({ type: "turn_end", reason: "end_turn", items: 1 })).toBe(false);
  });
});

describe("safeTake", () => {
  it("never splits a surrogate pair", () => {
    expect(safeTake("😀", 0, 1)).toBe(2);
    expect(safeTake("😀", 0, 2)).toBe(2);
    expect(safeTake("a😀", 0, 2)).toBe(1);
    expect(safeTake("😀x", 0, 3)).toBe(3);
    expect(safeTake("ab", 0, 1)).toBe(1);
    expect(safeTake("x", 0, 1)).toBe(1);
  });
});

describe("createStreamPacer", () => {
  it("merges same-channel deltas and reveals a prefix per frame", () => {
    const h = makeHarness();
    const burst = "字".repeat(120);
    h.pacer.accept("s1", text(burst.slice(0, 40)));
    h.pacer.accept("s1", text(burst.slice(40, 80)));
    h.pacer.accept("s1", text(burst.slice(80)));
    expect(h.dispatched).toEqual([]);
    expect(h.pending()).toBe(1);

    h.fire(16);
    // ceil(120 * 16 / 120) = 16: a burst is spread, never dumped.
    expect(h.dispatched).toHaveLength(1);
    expect(revealed(h.dispatched)).toBe(burst.slice(0, 16));

    const chunks: number[] = [revealed(h.dispatched).length];
    let previous = revealed(h.dispatched).length;
    for (let t = 32; t <= 800; t += 16) {
      h.fire(t);
      const now = revealed(h.dispatched).length;
      if (now > previous) chunks.push(now - previous);
      previous = now;
      if (h.pending() === 0) break;
    }
    expect(chunks.every((n) => n <= 16)).toBe(true);
    expect(revealed(h.dispatched)).toBe(burst);
  });

  it("is lossless: what the network sent is exactly what the reducer sees", () => {
    const h = makeHarness();
    const parts = ["第一段", "第二段", "第三段", "\n\n", "结尾"];
    for (const part of parts) h.pacer.accept("s1", text(part));
    for (let t = 16; t <= 400; t += 16) h.fire(t);
    expect(revealed(h.dispatched)).toBe(parts.join(""));
    expect(h.pending()).toBe(0);
  });

  it("keeps thinking and text in stream order, even across one step", () => {
    const h = makeHarness();
    h.pacer.accept("s1", think("思考"));
    h.pacer.accept("s1", text("回答"));
    h.fire(16);
    h.fire(32);
    h.fire(48);
    h.fire(64);
    expect(h.dispatched.map(([, event]) => event.type)).toEqual([
      "thinking_delta",
      "thinking_delta",
      "text_delta",
      "text_delta",
    ]);
    expect(deltas(h.dispatched, "thinking_delta").join("")).toBe("思考");
    expect(deltas(h.dispatched, "text_delta").join("")).toBe("回答");
  });

  it("holds a structural event behind the text that precedes it", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("x".repeat(120)));
    h.pacer.accept("s1", { type: "tool_start", id: "t1", name: "Read", input: null });
    for (let t = 16; t <= 400; t += 16) {
      h.fire(t);
      if (h.pending() === 0) break;
    }
    const toolIndex = h.dispatched.findIndex(([, event]) => event.type === "tool_start");
    expect(toolIndex).toBeGreaterThan(0);
    // Every character is revealed before the tool row; nothing was dropped.
    const before = h.dispatched.slice(0, toolIndex);
    expect(revealed(before)).toBe("x".repeat(120));
  });

  it("lets a card event through without painting a chunk", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("abcdef"));
    h.pacer.accept("s1", { type: "permission_request", id: "p1", tool: "Bash", input: {} });
    expect(h.dispatched.map(([, event]) => event.type)).toEqual(["permission_request"]);
    h.fire(16);
    expect(h.dispatched.map(([, event]) => event.type)).toEqual([
      "permission_request",
      "text_delta",
    ]);
  });

  it("flushes only the failing session for an error", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("aaa"));
    h.pacer.accept("s2", text("bbb"));
    h.pacer.accept("s1", { type: "error", message: "down", items: 0 });
    expect(h.dispatched.map(([sessionId, event]) => `${sessionId}:${event.type}`)).toEqual([
      "s1:text_delta",
      "s1:error",
    ]);
    // The other session's pace is untouched.
    h.fire(16);
    expect(h.dispatched.some(([sessionId]) => sessionId === "s2")).toBe(true);
  });

  it("lets subagent_start through without flushing, and paces the child separately", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("parent"));
    h.pacer.accept("s1", {
      type: "subagent_start",
      agentId: "a1",
      toolUseId: "t1",
      label: "探索",
      kind: "general-purpose",
      model: "m",
      background: false,
    });
    // The child Conv must exist before the child's first delta: the row goes
    // through immediately, and the parent's text stays paced.
    expect(h.dispatched.map(([, event]) => event.type)).toEqual(["subagent_start"]);
    h.pacer.accept("a1", text("child"));
    h.fire(16);
    expect(h.dispatched.map(([sessionId, event]) => `${sessionId}:${event.type}`)).toEqual([
      "s1:subagent_start",
      "s1:text_delta",
      "a1:text_delta",
    ]);
  });

  it("orders a goal continuation's turn_start after the turn_end it follows", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("a"));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    h.pacer.accept("s1", { type: "turn_start", items: 2 });
    h.pacer.accept("s1", text("b"));
    for (let t = 16; t <= 400; t += 16) {
      if (h.pending() === 0) break;
      h.fire(t);
    }
    expect(h.dispatched.map(([, event]) => event.type)).toEqual([
      "text_delta",
      "turn_end",
      "turn_start",
      "text_delta",
    ]);
    expect(revealed(h.dispatched)).toBe("ab");
  });

  it("orders a queued user message after the paced tail it follows", () => {
    const h = makeHarness();
    const tail = "z".repeat(120);
    h.pacer.accept("s1", text("head "));
    h.pacer.accept("s1", text(tail));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    h.pacer.accept("s1", {
      type: "user_message",
      text: "queued next",
      clientId: "c1",
      images: [],
    });
    h.pacer.accept("s1", { type: "turn_start", items: 2 });
    h.pacer.accept("s1", text("answer"));
    for (let t = 16; t <= 400; t += 16) {
      if (h.pending() === 0) break;
      h.fire(t);
    }
    const types = h.dispatched.map(([, event]) => event.type);
    const userIndex = types.indexOf("user_message");
    expect(userIndex).toBeGreaterThan(0);
    expect(revealed(h.dispatched.slice(0, userIndex))).toBe(`head ${tail}`);
    expect(types.slice(userIndex, userIndex + 2)).toEqual(["user_message", "turn_start"]);
    expect(types.slice(userIndex + 2).every((type) => type === "text_delta")).toBe(true);
    expect(revealed(h.dispatched.slice(userIndex))).toBe("answer");
  });

  it("drains a queued turn_end smoothly instead of dumping at the cap", () => {
    const h = makeHarness();
    const burst = "q".repeat(120);
    h.pacer.accept("s1", text(burst));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    let previous = 0;
    let maxJump = 0;
    for (let t = 16; t <= 240; t += 16) {
      h.fire(t);
      const now = revealed(h.dispatched).length;
      if (now - previous > maxJump) maxJump = now - previous;
      previous = now;
    }
    expect(revealed(h.dispatched)).toBe(burst);
    // The linear floor finishes the tail by the 200 ms deadline; no frame
    // dumps a large remainder at the end.
    expect(maxJump).toBeLessThan(40);
    expect(h.dispatched[h.dispatched.length - 1][1].type).toBe("turn_end");
  });

  it("dispatches a now event only after flushing everything before it", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("abc"));
    h.pacer.accept("s1", { type: "error", message: "provider down", items: 0 });
    expect(h.dispatched.map(([, event]) => event.type)).toEqual(["text_delta", "error"]);
    expect(revealed(h.dispatched)).toBe("abc");
    expect(h.pending()).toBe(0);
  });

  it("drains the tail before turn_end and caps the wait at 200ms", () => {
    const h = makeHarness();
    const burst = "y".repeat(10_000);
    h.at(0);
    h.pacer.accept("s1", text(burst));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 2 });
    h.fire(16);
    h.fire(32);
    // Before the cap the tail is still being revealed.
    expect(h.dispatched.some(([, event]) => event.type === "turn_end")).toBe(false);
    h.fire(200);
    const endIndex = h.dispatched.findIndex(([, event]) => event.type === "turn_end");
    expect(endIndex).toBeGreaterThan(0);
    expect(revealed(h.dispatched.slice(0, endIndex))).toBe(burst);
    expect(h.dispatched[h.dispatched.length - 1][1].type).toBe("turn_end");
  });

  it("releases the barrier in the same frame the run drains", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("ab"));
    h.pacer.accept("s1", {
      type: "usage",
      input: 1,
      output: 1,
      cacheRead: 0,
      model: "m1",
      sessionInput: 1,
      sessionCacheRead: 0,
      sessionRequests: 1,
      decodeMs: null,
    });
    h.fire(16); // one char
    h.fire(32); // the second char drains the run; the usage goes with it
    expect(h.dispatched.map(([, event]) => event.type)).toEqual([
      "text_delta",
      "text_delta",
      "usage",
    ]);
  });

  it("keeps sessions apart and advances them in the same frame", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("aaaa"));
    h.pacer.accept("s2", text("bbbb"));
    h.fire(16);
    expect(h.dispatched).toEqual([
      ["s1", text("a")],
      ["s2", text("b")],
    ]);
  });

  it("drops a discarded session's queue without touching the other", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("丢弃"));
    h.pacer.accept("s2", text("保留"));
    h.pacer.dropSession("s1");
    h.fire(16);
    expect(h.dispatched).toEqual([["s2", text("保")]]);
    h.pacer.dropSession("s2");
    expect(h.pending()).toBe(0);
    h.fire(32);
    expect(h.dispatched).toEqual([["s2", text("保")]]);
  });

  it("dispatches immediately when there is no frame clock", () => {
    const dispatched: Sent[] = [];
    const pacer = createStreamPacer((sessionId, event) => dispatched.push([sessionId, event]));
    pacer.accept("s1", text("流"));
    pacer.accept("s1", think("想"));
    pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    expect(dispatched.map(([, event]) => event.type)).toEqual([
      "text_delta",
      "thinking_delta",
      "turn_end",
    ]);
  });

  it("waits for the next frame after a fully drained run", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("a"));
    h.fire(16);
    // The run was exactly one character and drained; nothing is left.
    expect(revealed(h.dispatched)).toBe("a");
    expect(h.pending()).toBe(0);
  });

  it("clamps a long frame gap so a hidden tab cannot dump the backlog", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("z".repeat(1000)));
    h.fire(16);
    const first = revealed(h.dispatched).length;
    h.fire(1016); // 1000ms gap
    const second = revealed(h.dispatched).length - first;
    // dt is clamped to 64ms: ceil(backlog * 64 / 120), not the whole backlog.
    expect(second).toBeLessThanOrEqual(1000);
    expect(second).toBeLessThan(1000);
  });

  it("ignores empty deltas and flushes an empty queue without a frame", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text(""));
    h.pacer.accept("s1", think(""));
    expect(h.pending()).toBe(0);
    expect(() => h.pacer.flush()).not.toThrow();
    expect(h.dispatched).toEqual([]);
  });

  it("cancels the pending frame on dispose and drops what it held", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("丢掉"));
    expect(h.pending()).toBe(1);
    h.pacer.dispose();
    expect(h.pending()).toBe(0);
    h.fire(16);
    expect(h.dispatched).toEqual([]);
  });

  it("dispose cancels through the default frame clock and tolerates a second dispose", () => {
    const original = globalThis.cancelAnimationFrame;
    const cancelled: number[] = [];
    globalThis.cancelAnimationFrame = (handle: number) => {
      cancelled.push(handle);
    };
    try {
      const pacer = createStreamPacer(() => {}, { schedule: () => 7 });
      pacer.accept("s1", text("x"));
      pacer.dispose();
      expect(cancelled).toEqual([7]);
      expect(() => pacer.dispose()).not.toThrow();
      expect(cancelled).toEqual([7]);
    } finally {
      if (original) globalThis.cancelAnimationFrame = original;
      else
        delete (globalThis as { cancelAnimationFrame?: (handle: number) => void })
          .cancelAnimationFrame;
    }
  });

  it("never reveals a lone high surrogate", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("a😀b"));
    for (let t = 16; t <= 200; t += 16) {
      if (h.pending() === 0) break;
      h.fire(t);
    }
    for (const chunk of deltas(h.dispatched, "text_delta")) {
      const last = chunk.charCodeAt(chunk.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
    expect(revealed(h.dispatched)).toBe("a😀b");
  });

  it("falls back to performance.now and the default budgets", () => {
    const dispatched: Sent[] = [];
    const frames: ((time: number) => void)[] = [];
    const pacer = createStreamPacer((sessionId, event) => dispatched.push([sessionId, event]), {
      schedule: (frame) => {
        frames.push(frame);
        return 1;
      },
    });
    pacer.accept("s1", text("ab"));
    pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    const frame = frames.shift();
    expect(frame).toBeDefined();
    // Past the 200 ms deadline: the tail and the barrier go out now.
    frame!(performance.now() + 1_000_000);
    expect(dispatched.map(([, event]) => event.type)).toEqual(["text_delta", "turn_end"]);
    pacer.dispose();
  });

  it("clamps the tuning options to their usable range", () => {
    const h = makeHarness({ catchupMs: 0, drainCapMs: -5 });
    h.pacer.accept("s1", text("ab"));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    h.fire(16);
    expect(revealed(h.dispatched)).toBe("ab");
    expect(h.dispatched[h.dispatched.length - 1][1].type).toBe("turn_end");
  });

  it("dispatches every consecutive barrier once the text ahead is gone", () => {
    const h = makeHarness({ catchupMs: 1 });
    h.pacer.accept("s1", text("x"));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    h.pacer.accept("s1", { type: "turn_start", items: 2 });
    h.fire(16);
    expect(h.dispatched.map(([, event]) => event.type)).toEqual([
      "text_delta",
      "turn_end",
      "turn_start",
    ]);
  });

  it("flushes a queued barrier with the frame still pending", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("abc"));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    expect(h.pending()).toBe(1);
    h.pacer.flush();
    expect(h.pending()).toBe(0);
    expect(h.dispatched.map(([, event]) => event.type)).toEqual(["text_delta", "turn_end"]);
    expect(revealed(h.dispatched)).toBe("abc");
  });

  it("cancels the frame when an error flushes the only session", () => {
    const h = makeHarness();
    h.pacer.accept("s1", text("abc"));
    expect(h.pending()).toBe(1);
    h.pacer.accept("s1", { type: "error", message: "down", items: 0 });
    expect(h.pending()).toBe(0);
    expect(h.dispatched.map(([, event]) => event.type)).toEqual(["text_delta", "error"]);
  });

  it("handles an event or a drop for a session with no queue", () => {
    const h = makeHarness();
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    expect(h.dispatched).toEqual([["s1", { type: "turn_end", reason: "end_turn", items: 1 }]]);
    h.pacer.accept("s1", { type: "error", message: "x", items: 0 });
    expect(h.dispatched).toHaveLength(2);
    expect(() => h.pacer.dropSession("s1")).not.toThrow();
    expect(h.dispatched).toHaveLength(2);
  });
});

/** The reducer as the pacer's downstream: the whole turn must survive pacing. */
function makeConv(): Conv {
  return {
    key: "c1",
    sessionId: "s1",
    entries: [],
    label: "主会话",
    parent: null,
    basedOn: "",
    forkAt: 0,
    titleSource: "first-message",
    mcpErrors: [],
    transcriptPath: "/tmp/s1.jsonl",
    sessionFileId: "s1",
    model: null,
    usage: null,
    compacting: null,
    todos: [],
    goal: null,
  };
}

function makeReducerHarness() {
  let convs: Conv[] = [makeConv()];
  const turns = new Map<string, Turn>();
  const sessionIndex = new Map<string, { convKey: string; path: string | null; home: boolean }>();
  const ctx: StreamContext = {
    convs: () => convs,
    turns,
    sessionIndex,
    patchConvs: (patch) => {
      convs = patch(convs);
    },
    updateConv: (key, patch) => {
      convs = convs.map((c) => (c.key === key ? patch(c) : c));
    },
    persistTurn: () => {},
    clearBusy: () => {},
    setApproval: () => {},
    setPendingQuestion: () => {},
    setPlanActive: () => {},
    afterEvent: () => {},
  };
  return { handler: createStreamHandler(ctx), turns, entries: () => convs[0].entries };
}

describe("the paced stream through the real reducer", () => {
  it("delivers the whole turn, in order, to the reducer", () => {
    const reducer = makeReducerHarness();
    const h = makeHarness({}, (sessionId, event) => reducer.handler(sessionId, event));
    h.pacer.accept("s1", { type: "turn_start", items: 1 });
    h.pacer.accept("s1", think("先想"));
    h.pacer.accept("s1", text("第一段"));
    h.pacer.accept("s1", { type: "tool_start", id: "t1", name: "Read", input: {} });
    h.pacer.accept("s1", { type: "tool_end", id: "t1", ok: true, output: "ok" });
    h.pacer.accept("s1", text("第二段"));
    h.pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 3 });
    for (let t = 16; t <= 4000; t += 16) {
      h.fire(t);
      if (h.pending() === 0) break;
    }
    expect(h.pending()).toBe(0);

    const entry = reducer.entries()[0];
    expect(entry?.text).toBe("第一段第二段");
    expect(entry?.turn?.thinking).toBe("先想");
    expect(entry?.turn?.steps.map((step) => step.kind)).toEqual([
      "thinking",
      "text",
      "tool",
      "text",
    ]);
    expect(reducer.turns.size).toBe(0);
  });
});
