/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentQueuedInput } from "@/lib/tauri";
import { findConvBySession, type Conv, type Turn } from "./model";
import { createStreamHandler, type StreamContext } from "./streamEvents";
import { createStreamPacer } from "./streamPacer";
import { useInputQueue } from "./useSessionPresence";

/**
 * Queue lifecycle across the real modules: backend event sequence → stream
 * pacer → stream reducer + `useInputQueue`. The invariants are cross-layer:
 * a message is never in the queue strip and the transcript at the same time,
 * and a delivered message never splits the previous answer's paced tail.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    transcriptPath: null,
    sessionFileId: "s1",
    model: null,
    usage: null,
    compacting: null,
    todos: [],
    goal: null,
  };
}

type QueueApi = {
  queue: AgentQueuedInput[];
  setQueue: (sessionId: string, inputs: AgentQueuedInput[]) => void;
};

async function setup() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const api: QueueApi = { queue: [], setQueue: () => {} };
  function Probe() {
    const { queueFor, setQueue } = useInputQueue([], () => {});
    api.queue = queueFor("s1");
    api.setQueue = setQueue;
    return null;
  }
  await act(async () => {
    root.render(createElement(Probe));
  });

  let convs: Conv[] = [makeConv()];
  const turns = new Map<string, Turn>();
  const sessionIndex = new Map<string, { convKey: string; path: string | null; home: boolean }>();
  /** The last snapshot the backend broadcast, readable synchronously in dispatch. */
  let queueState: AgentQueuedInput[] = [];
  const log: string[] = [];
  const violations: string[] = [];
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
    onQueue: (sessionId, inputs) => {
      queueState = inputs;
      api.setQueue(sessionId, inputs);
    },
  };
  const handler = createStreamHandler(ctx);

  const dispatch = (sessionId: string, event: AgentEvent) => {
    log.push(event.type);
    handler(sessionId, event);
    const queued = queueState.some((input) => input.text === "排队消息");
    const inTranscript =
      findConvBySession(convs, "s1")?.entries.some(
        (entry) => entry.role === "user" && entry.text === "排队消息",
      ) ?? false;
    if (queued && inTranscript) violations.push(`both after ${event.type}`);
  };

  let clock = 0;
  let nextHandle = 1;
  const frames = new Map<number, (time: number) => void>();
  const pacer = createStreamPacer(dispatch, {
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
  });

  const accept = async (event: AgentEvent) => {
    await act(async () => {
      pacer.accept("s1", event);
    });
  };
  const fire = async (time: number) => {
    clock = time;
    const pending = [...frames.values()];
    frames.clear();
    await act(async () => {
      for (const frame of pending) frame(time);
    });
  };
  const drain = async () => {
    for (let t = 16; t <= 4000 && frames.size > 0; t += 16) await fire(t);
  };
  const close = async () => {
    pacer.dispose();
    await act(async () => root.unmount());
    host.remove();
  };
  return { api, convs: () => convs, log, violations, accept, fire, drain, close };
}

describe("queue lifecycle replay", () => {
  it("keeps a queued message out of the transcript until delivered, then clears the strip", async () => {
    const h = await setup();
    try {
      await h.accept({ type: "turn_start", items: 1 });
      await h.accept({ type: "text_delta", text: "旧回答" });
      await h.accept({
        type: "input_queue",
        inputs: [{ id: 1, text: "排队消息", imageCount: 0 }],
      });
      await h.accept({ type: "text_delta", text: "尾巴" });
      await h.accept({ type: "turn_end", reason: "end_turn", items: 2 });
      // Backend handoff: snapshot first, then the delivered message opens the next turn.
      await h.accept({ type: "input_queue", inputs: [] });
      await h.accept({
        type: "user_message",
        text: "排队消息",
        clientId: "c1",
        images: [],
      });
      await h.accept({ type: "turn_start", items: 3 });
      await h.accept({ type: "text_delta", text: "新回答" });
      await h.accept({ type: "turn_end", reason: "end_turn", items: 4 });

      // The queued message shows in the strip while the first answer is paced,
      // and the bubble stays out of the transcript until delivery.
      for (let t = 16; t <= 400 && h.api.queue.length === 0; t += 16) await h.fire(t);
      expect(h.api.queue.map((input) => input.text)).toEqual(["排队消息"]);
      const userBefore = h
        .convs()[0]
        ?.entries.filter((entry) => entry.role === "user")
        .map((entry) => entry.text);
      expect(userBefore).toEqual([]);

      await h.drain();

      // Once delivered, the strip is empty; the bubble follows the whole old answer.
      expect(h.api.queue).toEqual([]);
      expect(h.violations).toEqual([]);
      const entries = h.convs()[0]?.entries ?? [];
      expect(entries.map((entry) => entry.role)).toEqual(["assistant", "user", "assistant"]);
      expect(entries.map((entry) => entry.text)).toEqual(["旧回答尾巴", "排队消息", "新回答"]);

      // Order contract in the dispatched stream itself: the empty queue snapshot
      // precedes the user message, which follows every old-answer delta.
      const userIndex = h.log.indexOf("user_message");
      expect(userIndex).toBeGreaterThan(0);
      expect(h.log.lastIndexOf("input_queue")).toBeLessThanOrEqual(userIndex);
    } finally {
      await h.close();
    }
  });
});
