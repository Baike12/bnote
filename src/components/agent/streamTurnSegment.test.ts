import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import type { Conv, Turn } from "./model";
import { createStreamHandler, type StreamContext } from "./streamEvents";

/**
 * The live draft flag and the answer boundary (`turn_segment`).
 *
 * The transcript keys its streaming state on the draft flag and closes an
 * answer at `turn_segment`, so both are owned by the stream reducer and tested
 * here: the answer must survive a notice appended after it, and a backend
 * continuation after an answer must open its own entry without clearing busy.
 */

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

function makeHarness() {
  let convs: Conv[] = [makeConv()];
  const turns = new Map<string, Turn>();
  const sessionIndex = new Map<string, { convKey: string; path: string | null; home: boolean }>();
  const cleared: string[] = [];
  const closed: string[] = [];
  const boundaries: string[] = [];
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
    persistTurnBoundary: (convKey) => boundaries.push(convKey),
    clearBusy: (sessionId) => cleared.push(sessionId),
    setApproval: () => {},
    setPendingQuestion: () => {},
    setPlanActive: () => {},
    onTurnClosed: (convKey) => closed.push(convKey),
    afterEvent: () => {},
  };
  const handler = createStreamHandler(ctx);
  const send = (event: AgentEvent) => handler("s1", event);
  const entries = () => convs[0]?.entries ?? [];
  return { send, entries, turns, cleared, closed, boundaries };
}

describe("stream events: the live draft flag and the answer boundary", () => {
  it("the draft is marked live until commit, and a notice after it does not end it", () => {
    const h = makeHarness();
    h.send({ type: "turn_start", items: 1 });
    h.send({ type: "text_delta", text: "报告正文" });
    expect(h.entries()[0]).toMatchObject({ role: "assistant", draft: true });
    h.send({ type: "notice", text: "子代理完成" });
    expect(h.entries().map((e) => e.role)).toEqual(["assistant", "notice"]);
    // The notice lands after the draft, but the draft is still the live answer:
    // the transcript must not treat the turn as settled mid-stream.
    expect(h.entries()[0]?.draft).toBe(true);
    h.send({ type: "turn_end", reason: "end_turn", items: 2 });
    expect(h.entries()[0]?.draft).toBe(false);
  });

  it("turn_segment closes the finished answer and opens a fresh segment for the continuation", () => {
    const h = makeHarness();
    h.send({ type: "turn_start", items: 1 });
    h.send({ type: "thinking_delta", text: "汇总" });
    h.send({ type: "text_delta", text: "英伟达综合分析报告：正文。" });
    h.send({ type: "turn_segment", reason: "todo_gate" });
    // The answer is committed (not a draft), busy stays on, the turn is not
    // closed, and the record marks the boundary for the continuation.
    const answer = h.entries()[0];
    expect(answer).toMatchObject({ role: "assistant", text: "英伟达综合分析报告：正文。" });
    expect(answer?.draft).toBe(false);
    expect(h.cleared).toEqual([]);
    expect(h.closed).toEqual([]);
    // turn_start marked the first boundary; the segment marks the second.
    expect(h.boundaries).toEqual(["c1", "c1"]);
    expect(h.turns.has("c1")).toBe(false);
    // The continuation streams into its own entry below.
    h.send({ type: "tool_start", id: "t1", name: "TodoWrite", input: {} });
    h.send({ type: "tool_end", id: "t1", ok: true, output: "ok" });
    h.send({ type: "text_delta", text: "报告已完成。" });
    h.send({ type: "turn_end", reason: "end_turn", items: 4 });
    const entries = h.entries();
    expect(entries.map((e) => e.role)).toEqual(["assistant", "assistant"]);
    expect(entries[0]?.text).toBe("英伟达综合分析报告：正文。");
    expect(entries[1]?.text).toBe("报告已完成。");
    expect(entries[1]?.draft).toBe(false);
    expect(h.cleared).toEqual(["s1"]);
    expect(h.closed).toEqual(["c1"]);
  });

  it("an empty segment does not create a blank entry", () => {
    const h = makeHarness();
    h.send({ type: "turn_start", items: 1 });
    h.send({ type: "turn_segment", reason: "todo_gate" });
    expect(h.entries()).toHaveLength(0);
    // Only the turn_start boundary; the empty segment adds none.
    expect(h.boundaries).toEqual(["c1"]);
  });
});
