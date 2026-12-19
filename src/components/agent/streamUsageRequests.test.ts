import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import type { AgentUsage } from "@/study/agentUsage";
import type { Conv } from "./model";
import { createStreamHandler, type StreamContext } from "./streamEvents";

/** One empty main conversation; the reducer's usage case touches nothing else. */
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
  const persistedUsage: { convKey: string; usage: AgentUsage | null; model?: string }[] = [];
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
    persistTurn: () => {},
    persistUsage: (convKey, usage, model) => persistedUsage.push({ convKey, usage, model }),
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
    persistedUsage,
  };
}

const metrics = {
  input: 1_000,
  output: 50,
  cacheRead: 0,
  sessionInput: 1_000,
  sessionCacheRead: 0,
  sessionRequests: 1,
  decodeMs: 900,
};

describe("stream usage events: the per-request cache list", () => {
  it("replaces the conv's token counters and persists the serving model", () => {
    const h = harness();
    h.send({ type: "usage", ...metrics, model: "deepseek-v4" });
    expect(h.convs()[0]?.usage).toEqual(metrics);
    // Mirrored into the record so a restored session shows its occupancy.
    expect(h.persistedUsage).toEqual([{ convKey: "c1", usage: metrics, model: "deepseek-v4" }]);
  });

  it("appends every request with its own model and API-reported cache reads", () => {
    const h = harness();
    h.send({ type: "usage", ...metrics, model: "deepseek-v4" });
    h.send({
      type: "usage",
      input: 1_200,
      output: 60,
      cacheRead: 1_150,
      model: "deepseek-v4-pro",
      sessionInput: 2_200,
      sessionCacheRead: 1_150,
      sessionRequests: 2,
      decodeMs: 800,
    });
    const requests = h.convs()[0]?.usageRequests ?? [];
    expect(requests).toHaveLength(2);
    expect(
      requests.map((r) => ({ model: r.model, input: r.input, cacheRead: r.cacheRead })),
    ).toEqual([
      { model: "deepseek-v4", input: 1_000, cacheRead: 0 },
      { model: "deepseek-v4-pro", input: 1_200, cacheRead: 1_150 },
    ]);
    expect(requests.every((r) => typeof r.at === "number" && r.at > 0)).toBe(true);
  });
});
