import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentCards } from "./agentCards";
import { appendText, appendThinking, newTurn, pushToolStep, type ChatEntry } from "./model";
import { EntryRow, TurnWork } from "./transcriptTurn";

/**
 * The work section in the real DOM, driven through the streaming → done edge.
 *
 * The open-state rules have unit tests (turnWork.test.ts) and the wiring has
 * source gates (agentInteraction.test.ts), and the 2026-12-06 regression — a
 * completed turn kept its whole work process expanded — passed both: the rules
 * encoded the wrong product behavior, and a source string cannot see a
 * `<details>` that never collapses. This test mounts the component the panel
 * mounts, drives the same props edge, and reads the DOM's own `open`.
 */

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

/** A turn with one tool, as the stream reducer hands it over. */
function workEntry(over: { error?: string } = {}): ChatEntry {
  const turn = newTurn(1_000);
  pushToolStep(turn, "t1", 1_200);
  turn.tools.push({ id: "t1", name: "Read", input: { file: "a.md" }, ok: true });
  turn.turnMs = 4_000;
  if (over.error) turn.error = over.error;
  return { role: "assistant", text: "", at: 1_000, items: null, turn };
}

function mount(entry: ChatEntry, streaming: boolean, children?: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const render = (live: boolean) => {
    act(() => {
      root?.render(
        createElement(TurnWork, {
          entry,
          streaming: live,
          steps: entry.turn?.steps ?? [],
          disclosureKey: "test:1",
          children: children ?? createElement("p", null, "工具输出"),
        }),
      );
    });
  };
  render(streaming);
  return {
    render,
    section: () => {
      const el = host?.querySelector<HTMLDetailsElement>("details.agent-turn-work");
      if (!el) throw new Error("work section not mounted");
      return el;
    },
    summary: () => {
      const el = host?.querySelector<HTMLElement>("details.agent-turn-work > summary");
      if (!el) throw new Error("work summary not mounted");
      return el;
    },
  };
}

describe("the work section at the streaming → done edge", () => {
  it("a turn that ends on work collapses to 已工作 when it completes", () => {
    const { render, section } = mount(workEntry(), true);
    expect(section().open).toBe(true);
    render(false);
    expect(section().open).toBe(false);
  });

  it("a turn that failed stays open to show why", () => {
    const { render, section } = mount(workEntry({ error: "boom" }), true);
    render(false);
    expect(section().open).toBe(true);
  });

  it("a tool card opened inside does not pin the section open", () => {
    const card = createElement(
      "details",
      { className: "agent-tool" },
      createElement("summary", null, "Read"),
      createElement("p", null, "file contents"),
    );
    const { render, section } = mount(workEntry(), true, card);
    const tool = host?.querySelector<HTMLDetailsElement>("details.agent-tool");
    expect(tool).not.toBeNull();
    act(() => {
      if (tool) {
        tool.open = true;
        tool.dispatchEvent(new Event("toggle", { bubbles: true }));
      }
    });
    expect(tool?.open).toBe(true);
    render(false);
    expect(section().open).toBe(false);
  });

  it("a turn whose only tool is the silent ToolSearch draws no work section", () => {
    const turn = newTurn(1_000);
    pushToolStep(turn, "t1", 1_200);
    turn.tools.push({
      id: "t1",
      name: "ToolSearch",
      input: { query: "select:mcp__browseros__tabs" },
      ok: true,
    });
    turn.turnMs = 4_000;
    const entry: ChatEntry = { role: "assistant", text: "好了", at: 1_000, items: null, turn };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        createElement(TurnWork, {
          entry,
          streaming: false,
          steps: entry.turn?.steps ?? [],
          disclosureKey: "test:silent",
          children: createElement("p", null, "回答正文"),
        }),
      );
    });
    expect(host.querySelector("details.agent-turn-work")).toBeNull();
    expect(host.textContent).toContain("回答正文");
  });

  it("the user's own toggle of the section outranks the collapse", () => {
    const { render, section, summary } = mount(workEntry(), true);
    expect(section().open).toBe(true);
    act(() => summary().click());
    expect(section().open).toBe(false);
    // Still streaming: the automatic rule would reopen an untouched section
    // (no answer yet), so surviving this rerender proves React recorded the
    // user's choice, not only the DOM's own toggle.
    render(true);
    expect(section().open).toBe(false);
    render(false);
    expect(section().open).toBe(false);
  });

  it("every prose row stays visible outside the work runs", () => {
    // Visibility is decided by kind, never by position: narration between tool
    // calls ("现在修改 Rust 端。") is its own visible message and only the work
    // between prose stretches folds into runs.
    const turn = newTurn(1_000);
    appendThinking(turn, "先看现状", 1_100);
    pushToolStep(turn, "t1", 1_200);
    turn.tools.push({ id: "t1", name: "Read", input: {}, ok: true });
    appendText(turn, "现在修改 Rust 端。");
    pushToolStep(turn, "t2", 1_300);
    turn.tools.push({ id: "t2", name: "Edit", input: {}, ok: true });
    appendText(turn, "接下来修改两个流式循环。");
    pushToolStep(turn, "t3", 1_400);
    turn.tools.push({ id: "t3", name: "Edit", input: {}, ok: true });
    appendText(turn, "已完成。重试状态由后端驱动。");
    turn.turnMs = 4_000;
    const entry: ChatEntry = {
      role: "assistant",
      text: turn.text,
      at: 1_000,
      items: null,
      turn,
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const noop = () => {};
    act(() => {
      root?.render(
        createElement(EntryRow, {
          entry,
          index: 0,
          rowKey: "row:0",
          streaming: false,
          forkable: false,
          actions: false,
          onFork: noop,
          editable: false,
          editing: false,
          onEdit: noop,
          agents: createAgentCards(),
          onOpenAgent: noop,
          onStopAgent: noop,
        }),
      );
    });
    const sections = [
      ...(host.querySelectorAll<HTMLDetailsElement>("details.agent-turn-work") ?? []),
    ];
    expect(sections).toHaveLength(3);
    for (const section of sections) {
      expect(section.open).toBe(false);
      expect(section.textContent ?? "").not.toContain("现在修改 Rust 端。");
      expect(section.textContent ?? "").not.toContain("接下来修改两个流式循环。");
      expect(section.textContent ?? "").not.toContain("已完成。重试状态由后端驱动。");
    }
    const row = host.querySelector(".agent-msg-assistant");
    const text = row?.textContent ?? "";
    expect(text).toContain("现在修改 Rust 端。");
    expect(text).toContain("接下来修改两个流式循环。");
    expect(text).toContain("已完成。重试状态由后端驱动。");
  });

  it("keeps the report visible when a housekeeping tool and a short note follow it", () => {
    // The 2026-12-26 invest regression: the report was written, TodoWrite ran
    // (the todo gate), then a short closing note arrived. The report must stay
    // a visible message instead of being folded into the work section.
    const turn = newTurn(1_000);
    appendThinking(turn, "汇总四位专家的报告", 1_100);
    appendText(turn, "英伟达综合分析报告：正文。");
    pushToolStep(turn, "t1", 1_200);
    turn.tools.push({ id: "t1", name: "TodoWrite", input: {}, ok: true });
    appendText(turn, "报告已完成。");
    turn.turnMs = 4_000;
    const entry: ChatEntry = {
      role: "assistant",
      text: turn.text,
      at: 1_000,
      items: null,
      turn,
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const noop = () => {};
    act(() => {
      root?.render(
        createElement(EntryRow, {
          entry,
          index: 0,
          rowKey: "row:report",
          streaming: false,
          forkable: false,
          actions: false,
          onFork: noop,
          editable: false,
          editing: false,
          onEdit: noop,
          agents: createAgentCards(),
          onOpenAgent: noop,
          onStopAgent: noop,
        }),
      );
    });
    const sections = [
      ...(host.querySelectorAll<HTMLDetailsElement>("details.agent-turn-work") ?? []),
    ];
    expect(sections).toHaveLength(2);
    for (const section of sections) {
      expect(section.textContent ?? "").not.toContain("英伟达综合分析报告：正文。");
    }
    const row = host.querySelector(".agent-msg-assistant");
    expect(row?.textContent ?? "").toContain("英伟达综合分析报告：正文。");
    expect(row?.textContent ?? "").toContain("报告已完成。");
  });

  it("keeps the last text visible when a housekeeping tool call follows it", () => {
    // A reply that ends with a trailing tool call (no later prose) still has
    // its last text as the answer; it must stay outside the fold.
    const turn = newTurn(1_000);
    appendThinking(turn, "整理方案", 1_100);
    appendText(turn, "已停止下载。下面只给方案。");
    pushToolStep(turn, "t1", 1_200);
    turn.tools.push({ id: "t1", name: "TodoWrite", input: {}, ok: true });
    turn.turnMs = 4_000;
    const entry: ChatEntry = {
      role: "assistant",
      text: turn.text,
      at: 1_000,
      items: null,
      turn,
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const noop = () => {};
    act(() => {
      root?.render(
        createElement(EntryRow, {
          entry,
          index: 0,
          rowKey: "row:trailing",
          streaming: false,
          forkable: false,
          actions: false,
          onFork: noop,
          editable: false,
          editing: false,
          onEdit: noop,
          agents: createAgentCards(),
          onOpenAgent: noop,
          onStopAgent: noop,
        }),
      );
    });
    const sections = [
      ...(host.querySelectorAll<HTMLDetailsElement>("details.agent-turn-work") ?? []),
    ];
    for (const section of sections) {
      expect(section.textContent ?? "").not.toContain("已停止下载。下面只给方案。");
    }
    const row = host.querySelector(".agent-msg-assistant");
    expect(row?.textContent ?? "").toContain("已停止下载。下面只给方案。");
  });

  it("a live streaming turn grows its work rows and text as the draft mutates", () => {
    // `Turn` is a mutable draft: the stream handler mutates its steps in place
    // and republishes a fresh entry around the same turn object. Memoizing the
    // derived blocks on the turn's identity froze the row at its first delta,
    // so later tool calls and the final reply never appeared.
    const turn = newTurn(1_000);
    const entry = (): ChatEntry => ({
      role: "assistant",
      text: turn.text,
      at: 1_000,
      items: null,
      turn,
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const noop = () => {};
    const render = (streaming: boolean) => {
      act(() => {
        root?.render(
          createElement(EntryRow, {
            entry: entry(),
            index: 0,
            rowKey: "row:live",
            streaming,
            forkable: false,
            actions: false,
            onFork: noop,
            editable: false,
            editing: false,
            onEdit: noop,
            agents: createAgentCards(),
            onOpenAgent: noop,
            onStopAgent: noop,
          }),
        );
      });
    };
    render(true);
    act(() => {
      appendThinking(turn, "先想一想", 1_100);
    });
    render(true);
    expect(host.textContent ?? "").toContain("先想一想");
    // The tool row lands while the work run is still the live tail: the fold
    // is open, so its (lazy-mounted) body shows the call.
    act(() => {
      pushToolStep(turn, "t1", 1_200);
      turn.tools = [
        ...turn.tools,
        { id: "t1", name: "Bash", input: { command: "echo hi" }, ok: true },
      ];
    });
    render(true);
    expect(host.textContent ?? "").toContain("echo hi");
    // The reply arrives: the run is no longer the live tail, so it collapses
    // and its body unmounts; the answer is drawn outside the fold.
    act(() => {
      appendText(turn, "最终回答");
    });
    render(true);
    const row = host.querySelector(".agent-msg-assistant");
    expect(row?.textContent ?? "").toContain("最终回答");
    const section = host.querySelector<HTMLDetailsElement>("details.agent-turn-work");
    expect(section?.open).toBe(false);
    expect(section?.textContent ?? "").not.toContain("最终回答");
    expect(section?.textContent ?? "").not.toContain("echo hi");
  });
});
