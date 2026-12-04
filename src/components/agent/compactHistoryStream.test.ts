import { describe, expect, it } from "vitest";
import type { AgentChatItem, AgentEvent } from "@/lib/tauri";
import type { CompactBoundary, Conv, Turn } from "./model";
import { createStreamHandler, type StreamContext } from "./streamEvents";

/**
 * `compact_end.history` is the replacement the backend installed. The panel
 * must carry it onto the boundary row and hand it to the record writer —
 * otherwise a restart rebuilds the pre-compaction transcript and overflows
 * again. The full reducer suite lives in `streamEvents.test.ts`; this file
 * pins only the history hand-off.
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
  const boundaries: CompactBoundary[] = [];
  const ctx: StreamContext = {
    convs: () => convs,
    turns,
    sessionIndex: new Map(),
    patchConvs: (patch) => {
      convs = patch(convs);
    },
    updateConv: (key, patch) => {
      convs = convs.map((c) => (c.key === key ? patch(c) : c));
    },
    persistTurn: () => {},
    persistCompact: (_convKey, boundary) => boundaries.push(boundary),
    clearBusy: () => {},
    setApproval: () => {},
    setPendingQuestion: () => {},
    setPlanActive: () => {},
    onTurnClosed: () => {},
    onSubagentStart: () => {},
    onSubagentEnd: () => {},
    markBusy: () => {},
    onJobs: () => {},
    onJobOutput: () => {},
    onToolEdited: () => {},
    resolveInteraction: () => {},
    afterEvent: () => {},
    discarding: () => false,
  };
  const handler = createStreamHandler(ctx);
  return {
    send: (event: AgentEvent) => handler("s1", event),
    entry: () => convs[0]?.entries[0],
    boundaries,
  };
}

const history: AgentChatItem[] = [
  { type: "message", role: "user", content: [{ type: "text", text: "summary" }] },
  { type: "message", role: "assistant", content: [{ type: "text", text: "kept" }] },
];

describe("stream events: the compact boundary carries the replacement history", () => {
  it("passes history to the record writer and onto the boundary row", () => {
    const h = makeHarness();
    h.send({
      type: "compact_end",
      auto: true,
      before: 40,
      after: 2,
      summary: "the summary",
      history,
    });

    expect(h.boundaries).toHaveLength(1);
    expect(h.boundaries[0]).toMatchObject({
      auto: true,
      before: 40,
      after: 2,
      summary: "the summary",
      history,
    });
    const entry = h.entry();
    expect(entry?.role).toBe("compact");
    expect(entry?.compact?.history).toEqual(history);
  });

  it("an event without history still produces the boundary row", () => {
    const h = makeHarness();
    h.send({ type: "compact_end", auto: false, before: 3, after: 1, summary: "s" });
    expect(h.boundaries[0]?.history).toBeUndefined();
    expect(h.entry()?.compact?.history).toBeUndefined();
  });
});
