import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import type { Conv, Turn } from "./model";
import { applyStart } from "./subagents";
import { createStreamHandler, type StreamContext } from "./streamEvents";

function makeConv(key: string, sessionId: string): Conv {
  return {
    key,
    sessionId,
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
  let convs: Conv[] = [makeConv("c1", "s1")];
  const turns = new Map<string, Turn>();
  const sessionIndex = new Map<string, { convKey: string; path: string | null; home: boolean }>();
  const persisted: string[] = [];
  const queues: {
    sessionId: string;
    inputs: { id: number; text: string; imageCount: number }[];
  }[] = [];
  const userLines: { convKey: string; text: string; hasImages: boolean }[] = [];
  const revealed: string[] = [];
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
    persistTurn: (convKey) => persisted.push(convKey),
    persistCompact: () => {},
    clearBusy: () => {},
    setApproval: () => {},
    setPendingQuestion: () => {},
    setPlanActive: () => {},
    onTurnClosed: () => {},
    onSubagentStart: (parentSessionId, event) => {
      convs = convs.map((c) =>
        c.sessionId === parentSessionId
          ? { ...c, agents: applyStart(c.agents ?? [], event, c.key, Date.now()) }
          : c,
      );
    },
    onJobs: () => {},
    onJobOutput: () => {},
    onQueue: (sessionId, inputs) => queues.push({ sessionId, inputs }),
    persistUserLine: (convKey, text, images) =>
      userLines.push({ convKey, text, hasImages: Boolean(images?.length) }),
    afterUserMessage: (convKey) => revealed.push(convKey),
    resolveInteraction: () => {},
    afterEvent: () => {},
    discarding: () => false,
  };
  const handler = createStreamHandler(ctx);
  const send = (event: AgentEvent) => handler("s1", event);
  return { send, convs: () => convs, turns, persisted, queues, userLines, revealed };
}

describe("stream events: backend queue, steering and detached agents", () => {
  it("routes the backend queue snapshot to the panel", () => {
    const h = harness();
    h.send({ type: "input_queue", inputs: [{ id: 7, text: "next", imageCount: 2 }] });
    expect(h.queues).toEqual([
      { sessionId: "s1", inputs: [{ id: 7, text: "next", imageCount: 2 }] },
    ]);
  });

  it("appends a queued/steered user message and persists the local line", () => {
    const h = harness();
    h.send({ type: "user_message", text: "queued later", clientId: "c1", images: [] });
    const entry = h.convs()[0].entries[0];
    expect(entry.role).toBe("user");
    expect(entry.text).toBe("queued later");
    expect(h.userLines).toEqual([{ convKey: "c1", text: "queued later", hasImages: false }]);
  });

  it("closes the pre-steering segment so the continuation lands below the user message", () => {
    const h = harness();
    h.send({ type: "turn_start", items: 1 });
    h.send({ type: "text_delta", text: "before steer" });
    h.send({ type: "user_message", text: "steer now", clientId: "c2" });
    expect(h.turns.has("c1")).toBe(false);
    expect(h.persisted.length).toBeGreaterThanOrEqual(1);
    h.send({ type: "text_delta", text: "after steer" });
    h.send({ type: "turn_end", reason: "end_turn", items: 3 });
    const entries = h.convs()[0].entries;
    expect(entries.map((e) => e.role)).toEqual(["assistant", "user", "assistant"]);
    expect(entries[0].text).toBe("before steer");
    expect(entries[2].text).toBe("after steer");
  });

  it("keeps the images and reveals the bubble for a queued/steered message", () => {
    const h = harness();
    h.send({
      type: "user_message",
      text: "with image",
      clientId: "c3",
      images: [{ mediaType: "image/png", data: "AAA" }],
    });
    expect(h.convs()[0].entries[0].images).toHaveLength(1);
    expect(h.userLines).toEqual([{ convKey: "c1", text: "with image", hasImages: true }]);
    expect(h.revealed).toEqual(["c1"]);
  });

  it("does not persist or duplicate a remote view's queue delivery", () => {
    const h = harness();
    h.convs()[0].origin = "remote";
    h.send({ type: "user_message", text: "from phone", clientId: "r1", images: [] });
    expect(h.convs()[0].entries[0].text).toBe("from phone");
    expect(h.userLines).toHaveLength(0);
    expect(h.revealed).toEqual(["c1"]);
  });

  it("ignores the empty-clientId edit echo, which appended its own bubble", () => {
    const h = harness();
    h.send({ type: "user_message", text: "edited", clientId: "" });
    expect(h.convs()[0].entries).toHaveLength(0);
    expect(h.userLines).toHaveLength(0);
  });

  it("marks a detached agent row as a background task", () => {
    const h = harness();
    h.send({
      type: "subagent_start",
      agentId: "child-1",
      toolUseId: "t1",
      label: "explore",
      kind: "explore",
      model: "m",
      background: false,
    });
    h.send({ type: "subagent_detached", agentId: "child-1", taskId: "a3" });
    const run = h.convs()[0].agents?.find((a) => a.agentId === "child-1");
    expect(run?.background).toBe(true);
  });
});
