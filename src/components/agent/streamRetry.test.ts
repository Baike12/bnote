import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import type { Conv } from "./model";
import { createStreamHandler, type StreamContext } from "./streamEvents";

/** One empty main conversation; the reducer's retry row touches nothing else. */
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

function harness() {
  let convs: Conv[] = [makeConv()];
  let persisted = 0;
  const ctx: StreamContext = {
    convs: () => convs,
    turns: new Map(),
    sessionIndex: new Map(),
    patchConvs: (patch) => {
      convs = patch(convs);
    },
    updateConv: (key, patch) => {
      convs = convs.map((c) => (c.key === key ? patch(c) : c));
    },
    persistTurn: () => {
      persisted += 1;
    },
    clearBusy: () => {},
    setApproval: () => {},
    setPendingQuestion: () => {},
    setPlanActive: () => {},
    afterEvent: () => {},
  };
  const handler = createStreamHandler(ctx);
  return {
    send: (event: AgentEvent) => handler("s1", event),
    convs: () => convs,
    persisted: () => persisted,
  };
}

describe("stream retry state: one owned status row", () => {
  it("follows the latest attempt while the failure persists", () => {
    const h = harness();
    h.send({ type: "retry", text: "请求失败(HTTP 503),2s 后重试 3/10" });
    h.send({ type: "retry", text: "请求失败(HTTP 503),4s 后重试 4/10" });
    expect(h.convs()[0]?.entries).toEqual([
      expect.objectContaining({
        role: "notice",
        noticeId: "retry",
        text: "请求失败(HTTP 503),4s 后重试 4/10",
      }),
    ]);
    expect(h.persisted()).toBe(0);
  });

  it("recovery removes the row instead of leaving it in the transcript", () => {
    const h = harness();
    h.send({ type: "retry", text: "请求失败(HTTP 503),2s 后重试 3/10" });
    h.send({ type: "retry", text: null });
    expect(h.convs()[0]?.entries).toEqual([]);
    expect(h.persisted()).toBe(0);
  });

  it("a clear with no row on screen changes nothing", () => {
    const h = harness();
    h.send({ type: "retry", text: null });
    expect(h.convs()[0]?.entries).toEqual([]);
  });
});
