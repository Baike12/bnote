import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { newTurn, pushToolStep, type ChatEntry } from "./model";
import { TurnWork } from "./transcriptTurn";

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
          answer: false,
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
          answer: true,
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
});
