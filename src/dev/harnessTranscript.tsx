import { createElement, createRef, useState, type Dispatch, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { renderAgentMarkdown } from "@/study/agentMarkdown";
import { HtmlPreview } from "@/components/agent/HtmlPreview";
import { AgentTranscript } from "@/components/agent/Transcript";
import { AgentHighlightContext, type AgentHighlightApi } from "@/components/agent/AgentHighlights";
import { createAgentCards } from "@/components/agent/agentCards";
import { AgentTodos } from "@/components/agent/TodoPanel";
import { SubagentRun } from "@/components/agent/subagents";
import { createStreamHandler, type StreamContext } from "@/components/agent/streamEvents";
import { createStreamPacer } from "@/components/agent/streamPacer";
import {
  appendText,
  appendThinking,
  closeThinking,
  entriesFromLines,
  newTurn,
  pushToolStep,
  type ChatEntry,
  type Conv,
  type Turn,
} from "@/components/agent/model";

window.__renderAgentMd = renderAgentMarkdown;

/**
 * One real HtmlPreview (the live render of an agent `html` code block). The
 * browser has no packaged CSP and no custom scheme, so this exercises the
 * blob: fallback plus the height channel and the preview/code toggle; the
 * agent-preview protocol path is native-only.
 */
window.__mountHtmlPreview = (code: string) => {
  for (const stale of document.querySelectorAll("#html-preview-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "html-preview-host";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:420px;height:100vh;z-index:9999;background:var(--bg1)";
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(createElement(HtmlPreview, { code }));
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The real assistant transcript. Two shapes:
 *
 * - record lines: one line is one provider round, rendered thinking → the
 *   prose written before the round's calls → the calls;
 * - `rows`: one live turn built through the model helpers, the way a coding
 *   session streams it (and what the row order bug was about).
 *
 * Either way the turn's trailing text is drawn outside the collapsible work
 * section, and prose followed by more work stays inside at its position.
 */
window.__mountTranscript = (lines = [], opts = {}) => {
  for (const stale of document.querySelectorAll("#transcript-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "transcript-host";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:520px;height:100vh;z-index:9999;background:var(--bg1);overflow:auto";
  document.body.appendChild(host);
  const root = createRoot(host);
  const cards = createAgentCards();
  const agent = opts.agent;
  const toolUseId = agent ? (agent.toolUseId ?? "call-1") : null;
  if (agent && toolUseId) {
    // The real registry the transcript rows subscribe to, holding the run and
    // its own entries.
    const run: SubagentRun = {
      agentId: agent.agentId ?? "agent-1",
      toolUseId,
      label: agent.label,
      kind: "general-purpose",
      model: agent.model ?? "test-model",
      status: agent.status ?? "running",
      startedAt: agent.startedAt ?? Date.now() - 12_000,
      endedAt: agent.status && agent.status !== "running" ? Date.now() : null,
      tokens: agent.tokens ?? null,
      report: agent.report ?? null,
      background: false,
      convKey: `harness::agent::${agent.agentId ?? "agent-1"}`,
    };
    const childEntries = (agent.entries ?? []).map((entry, i) => ({
      role: entry.role,
      text: entry.text,
      at: 1_000 + i * 1_000,
      items: null,
    }));
    cards.replace(new Map([[toolUseId, { run, entries: childEntries }]]));
  }
  // The Agent call itself: the card stands in for its tool row, so the turn
  // needs that call.
  const rows = [...(opts.rows ?? [])];
  if (agent && toolUseId && !rows.some((row) => row.kind === "tool" && row.id === toolUseId)) {
    rows.push({ kind: "tool", id: toolUseId, name: "Agent", output: agent.output });
  }
  let entries = entriesFromLines(lines);
  if (rows.length > 0) {
    const turn = newTurn(1_000);
    let at = 1_000;
    for (const row of rows) {
      at += 1_000;
      if (row.kind === "think") {
        appendThinking(turn, row.text, at);
        closeThinking(turn, at + 400);
      } else if (row.kind === "text") {
        appendText(turn, row.text);
      } else {
        turn.tools.push({
          id: row.id,
          name: row.name,
          input: row.input,
          output: row.output,
          ok: row.output === undefined ? undefined : true,
        });
        pushToolStep(turn, row.id, at);
      }
    }
    entries = [
      {
        role: "assistant",
        text: turn.text,
        at,
        items: null,
        turn,
        draft: Boolean(opts.streaming),
      },
    ];
  }
  root.render(
    createElement(AgentTranscript, {
      scrollRef: createRef<HTMLDivElement>(),
      entries,
      busy: Boolean(opts.streaming),
      welcome: null,
      onFork: () => {},
      editTarget: opts.editTarget ?? null,
      editingIndex: opts.editingIndex ?? null,
      onEdit: (index: number) => {
        host.dataset.lastAction = `edit:${index}`;
      },
      agents: cards,
      onOpenAgent: (key: string) => {
        host.dataset.lastAction = `open:${key}`;
      },
      onStopAgent: (run: SubagentRun) => {
        host.dataset.lastAction = `stop:${run.agentId}`;
      },
    }),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The real agent transcript with one synthetic assistant turn built through
 * the real model helpers; returns the unmount function. Verifies the work
 * rows' stream order (thinking / narration / tool calls) in the real DOM
 * without a backend.
 */
window.__mountAgentTranscript = (spec) => {
  for (const stale of document.querySelectorAll("#agent-transcript-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-transcript-host";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec.width ?? 520}px;height:100vh;z-index:9999;display:flex;background:var(--bg1)`;
  document.body.appendChild(host);

  const turn = newTurn(Date.now() - 90_000);
  turn.turnMs = 90_000;
  for (const row of spec.rows) {
    if (row.kind === "thinking") {
      appendThinking(turn, row.text, Date.now() - 80_000);
      closeThinking(turn, Date.now() - 70_000);
    } else if (row.kind === "text") {
      appendText(turn, row.text);
    } else {
      turn.tools.push({
        id: row.id,
        name: row.name,
        input: row.input,
        output: row.output,
        ok: row.ok ?? true,
      });
      pushToolStep(turn, row.id, Date.now());
    }
  }
  const entry: ChatEntry = {
    role: "assistant",
    text: turn.text,
    at: Date.now(),
    turn,
    items: null,
    draft: spec.busy ?? false,
  };

  const root = createRoot(host);
  // The highlight list the panel would hold for this conversation: a `md`
  // anchor points at the stored-message index of the entry (0 here).
  const annotations = (spec.highlights ?? []).map((h, i) => ({
    id: `hl-${i}`,
    target: { kind: "md" as const, entry: 0, step: 0 },
    quote: h.quote,
    prefix: h.prefix ?? "",
    suffix: h.suffix ?? "",
    offset: h.offset ?? 0,
    createdAt: 1,
  }));
  const highlightsApi: AgentHighlightApi = {
    tool: spec.highlightTool ?? false,
    annotations,
    addMd: (entryIndex, step, anchor) => {
      host.dataset.lastAction = `add:${entryIndex}:${step}:${anchor.quote}`;
    },
    remove: (id) => {
      host.dataset.lastAction = `remove:${id}`;
    },
    setHtml: (code, list) => {
      host.dataset.lastAction = `html:${code}:${list.length}`;
    },
  };
  root.render(
    createElement(
      AgentHighlightContext.Provider,
      { value: highlightsApi },
      createElement(AgentTranscript, {
        scrollRef: createRef<HTMLDivElement>(),
        entries: [entry],
        busy: spec.busy ?? false,
        fileRoot: spec.fileRoot ?? null,
        welcome: null,
        onFork: () => {},
        agents: createAgentCards(),
        onOpenAgent: () => {},
        onStopAgent: () => {},
      }),
    ),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The streaming pipeline probe: the real transcript and reducer behind the
 * stream pacer.
 *
 * The clock is manual — `run` paints one frame at a time — so the measurement
 * does not depend on rAF. A BrowserOS tab opens in the background, where rAF is
 * throttled, and a wall-clock probe would measure the tab rather than the
 * pipeline. `flushSync` makes each frame's React commit readable immediately,
 * which is exactly what "how many characters did this frame paint" means.
 */
window.__mountStreamProbe = (spec) => {
  const bursts = spec.bursts ?? 20;
  const burstSize = spec.burstSize ?? 30;
  const intervalMs = spec.intervalMs ?? 100;
  const width = spec.width ?? 520;
  for (const stale of document.querySelectorAll("#stream-probe-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "stream-probe-host";
  host.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:100vh;z-index:9999;display:flex;background:var(--bg1)`;
  document.body.appendChild(host);

  const cards = createAgentCards();
  const scrollRef = createRef<HTMLDivElement>();
  const makeConv = (): Conv => ({
    key: "c1",
    sessionId: "s1",
    entries: [],
    label: "探针",
    parent: null,
    basedOn: "",
    forkAt: 0,
    titleSource: "first-message",
    mcpErrors: [],
    transcriptPath: null,
    sessionFileId: null,
    model: null,
    usage: null,
    compacting: null,
    todos: [],
    goal: null,
  });
  let convs: Conv[] = [makeConv()];
  const turns = new Map<string, Turn>();
  const sessionIndex = new Map<string, { convKey: string; path: string | null; home: boolean }>();
  let setEntries: Dispatch<SetStateAction<ChatEntry[]>> = () => {};

  function Probe() {
    const [entries, set] = useState<ChatEntry[]>([]);
    setEntries = set;
    return createElement(AgentTranscript, {
      scrollRef,
      entries,
      busy: true,
      welcome: null,
      onFork: () => {},
      agents: cards,
      onOpenAgent: () => {},
      onStopAgent: () => {},
    });
  }

  const root = createRoot(host);
  flushSync(() => root.render(createElement(Probe)));

  const ctx: StreamContext = {
    convs: () => convs,
    turns,
    sessionIndex,
    patchConvs: (patch) => {
      convs = patch(convs);
      setEntries(convs[0]?.entries ?? []);
    },
    updateConv: (key, patch) => {
      convs = convs.map((c) => (c.key === key ? patch(c) : c));
      setEntries(convs[0]?.entries ?? []);
    },
    persistTurn: () => {},
    clearBusy: () => {},
    setApproval: () => {},
    setPendingQuestion: () => {},
    setPlanActive: () => {},
    afterEvent: () => {},
  };
  const handle = createStreamHandler(ctx);

  let clock = 0;
  let pendingFrame: ((time: number) => void) | null = null;
  const pacer = createStreamPacer(handle, {
    schedule: (frame) => {
      pendingFrame = frame;
      return 1;
    },
    cancel: () => {
      pendingFrame = null;
    },
    now: () => clock,
  });

  const run = () => {
    const total = bursts * burstSize;
    const sentence = "这是一段流式输出的文字，用来观察每一帧画出了多少字符。";
    const samples: { t: number; len: number }[] = [];
    const visible = () => {
      const nodes = host.querySelectorAll<HTMLElement>(".agent-md");
      return nodes.length === 0 ? 0 : (nodes[nodes.length - 1].textContent ?? "").length;
    };
    const frameMs = 16;
    const lastBurstAt = (bursts - 1) * intervalMs;
    let nextBurst = 0;
    let lastArrival = 0;
    for (let t = 0; t <= lastBurstAt + 800; t += frameMs) {
      clock = t;
      if (pendingFrame !== null) {
        const frame = pendingFrame;
        pendingFrame = null;
        flushSync(() => frame(t));
      }
      while (nextBurst < bursts && nextBurst * intervalMs <= t) {
        const piece = sentence
          .repeat(Math.ceil(burstSize / sentence.length) + 1)
          .slice(0, burstSize);
        clock = t;
        flushSync(() => pacer.accept("s1", { type: "text_delta", text: piece }));
        lastArrival = t;
        nextBurst += 1;
        if (nextBurst === bursts) {
          flushSync(() => pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 }));
        }
      }
      samples.push({ t, len: visible() });
    }
    let maxJump = 0;
    let frames = 0;
    let previous = 0;
    for (const sample of samples) {
      const jump = sample.len - previous;
      if (jump > 0) frames += 1;
      if (jump > maxJump) maxJump = jump;
      previous = sample.len;
    }
    const final = samples.find((sample) => sample.len >= total);
    return {
      pipeline: "pacer" as const,
      total,
      frames,
      maxJump,
      timeToFinal: final === undefined ? -1 : final.t - lastArrival,
      samples,
    };
  };

  return {
    run,
    unmount: () => {
      pacer.dispose();
      root.unmount();
      host.remove();
    },
  };
};

/**
 * The todo panel above the composer: the real AgentTodos with a fake list, to
 * verify the collapsed header (done/total, the running item, the bar) and the
 * rows behind one click.
 */
window.__mountAgentTodos = (spec) => {
  for (const stale of document.querySelectorAll("#agent-todos-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-todos-host";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec.width ?? 360}px;z-index:9999;display:flex;flex-direction:column;justify-content:flex-end;background:var(--bg1);padding:8px`;
  document.body.appendChild(host);
  const panel = document.createElement("aside");
  panel.className = "agent-panel";
  panel.style.setProperty("--agent-fs", "1");
  panel.style.display = "flex";
  panel.style.flexDirection = "column";
  host.appendChild(panel);
  const root = createRoot(panel);
  const todos = spec.todos.map((todo) => ({
    content: todo.content,
    status: todo.status,
    active_form: todo.active_form ?? todo.content,
  }));
  root.render(
    createElement(AgentTodos, {
      todos,
      // The real panel keys the component by the conversation: remounting on a
      // toggle shows the state the user sees next time they switch sessions.
    }),
  );
  // Report the disclosure state as it changes (a MutationObserver on the
  // aria-expanded attribute keeps the component itself untouched).
  const watch = new MutationObserver(() => {
    const head = host.querySelector(".agent-todos-head");
    if (head) {
      host.dataset.lastAction =
        head.getAttribute("aria-expanded") === "true" ? "toggle:open" : "toggle:closed";
    }
  });
  watch.observe(host, { attributes: true, subtree: true, attributeFilter: ["aria-expanded"] });
  return () => {
    watch.disconnect();
    root.unmount();
    host.remove();
  };
};

/**
 * Study mode PDF: put a PDF's bytes into the fake vault and open the reader.
 * __mountStudyLayout() must be called first; the annotation persistence goes through the same fake readFile/writeFile.
 */
