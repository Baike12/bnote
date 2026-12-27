import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentTranscript } from "./Transcript";
import { createAgentCards } from "./agentCards";
import {
  appendText,
  appendThinking,
  closeThinking,
  newTurn,
  pushToolStep,
  type ChatEntry,
} from "./model";
import { WORK_BLOCK_MAX_STEPS } from "./turnBlocks";
import { UNIT_MAX_BLOCKS } from "./transcriptUnits";

/**
 * The mounted transcript window is bounded by the unit budget and by the
 * folded work chunks, not by the turn's length.
 *
 * The 2026-12-27 freeze: one restored turn with 81 assistant rounds mounted as
 * a single virtual unit, with every closed work fold's tool and thinking rows
 * still in the DOM (~1,700 `<details>`, thousands of layout objects). WebKit's
 * IME caret-rect line walk over that DOM blocked the main thread for minutes.
 * jsdom has no layout engine, so this test locks the structural invariants
 * instead: a pathological turn mounts only the windowed units, each unit holds
 * at most UNIT_MAX_BLOCKS rendered blocks, one work fold holds at most
 * WORK_BLOCK_MAX_STEPS steps, and a collapsed fold's body is not in the DOM.
 */

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

/** A turn of alternating prose and one-tool work runs: `blocks` rendered blocks. */
function alternatingTurn(blocks: number, draft = false): ChatEntry {
  const turn = newTurn(1_000);
  turn.turnMs = 90_000;
  for (let i = 0; i < blocks; i += 1) {
    if (i % 2 === 0) {
      appendText(turn, `段落 ${i}`);
    } else {
      const id = `t${i}`;
      pushToolStep(turn, id, 1_000 + i);
      turn.tools.push({
        id,
        name: "Bash",
        input: { command: `echo step-${i}` },
        output: `out ${i}`,
        ok: true,
      });
    }
  }
  return { role: "assistant", text: turn.text, at: 1_000, items: null, turn, draft };
}

/** A restored-style turn with one continuous work run of `steps` thinking/tool rounds. */
function oneLongRun(steps: number, draft = false, withText = true): ChatEntry {
  const turn = newTurn(1_000);
  turn.turnMs = 90_000;
  for (let i = 0; i < steps; i += 1) {
    if (i % 2 === 0) {
      appendThinking(turn, `想 ${i}`, 1_000 + i);
      closeThinking(turn, 1_000 + i);
    } else {
      const id = `t${i}`;
      pushToolStep(turn, id, 1_000 + i);
      turn.tools.push({
        id,
        name: "Bash",
        input: { command: `echo step-${i}` },
        output: `out ${i}`,
        ok: true,
      });
    }
  }
  if (withText) appendText(turn, "最终回答");
  return { role: "assistant", text: turn.text, at: 1_000, items: null, turn, draft };
}

function mount(entries: ChatEntry[], busy = false): HTMLDivElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(AgentTranscript, {
        scrollRef: createRef<HTMLDivElement>(),
        entries,
        busy,
        welcome: null,
        onFork: () => {},
        agents: createAgentCards(),
        onOpenAgent: () => {},
        onStopAgent: () => {},
      }),
    );
  });
  return host;
}

describe("the transcript mounts a bounded window of a long turn", () => {
  it("mounts only the windowed units, and each unit holds at most the block budget", () => {
    const blocks = 200;
    const entries: ChatEntry[] = [
      { role: "user", text: "讲一下整个推理引擎", at: 0, items: null },
      alternatingTurn(blocks),
    ];
    const view = mount(entries);

    const units = view.querySelectorAll<HTMLElement>(".agent-unit");
    // No viewport height in jsdom: the window is the first unit plus the
    // overscan on each side — independent of how many units the turn has.
    expect(units.length).toBe(3);
    const workFolds = Array.from(units).reduce(
      (sum, unit) => sum + unit.querySelectorAll(".agent-turn-work").length,
      0,
    );
    expect(workFolds).toBeGreaterThan(0);
    expect(workFolds).toBeLessThanOrEqual(units.length * UNIT_MAX_BLOCKS);

    // The turn has 100 work folds and 100 text stretches; the far tail is not
    // in the DOM at all.
    expect(view.querySelectorAll(".agent-turn-work").length).toBeLessThan(blocks / 10);
    expect(view.textContent).toContain("段落 0");
    expect(view.textContent).not.toContain(`段落 ${blocks - 2}`);
    expect(view.textContent).not.toContain(`step-${blocks - 1}`);
  });

  it("keeps a collapsed work fold's rows out of the DOM for a long restored turn", () => {
    // The incident's shape: one work run with dozens of rounds, settled, every
    // fold collapsed. Previously every tool/thinking row stayed mounted inside
    // the closed folds.
    const entries: ChatEntry[] = [
      { role: "user", text: "做一个推理引擎教程", at: 0, items: null },
      oneLongRun(95),
    ];
    const view = mount(entries);

    // 95 steps fold into chunks of at most WORK_BLOCK_MAX_STEPS.
    const folds = view.querySelectorAll(".agent-turn-work");
    expect(folds.length).toBe(Math.ceil(95 / WORK_BLOCK_MAX_STEPS));
    for (const fold of folds) expect((fold as HTMLDetailsElement).open).toBe(false);
    // No collapsed fold has mounted a thinking block or tool card.
    expect(view.querySelectorAll(".agent-tool").length).toBe(0);
    expect(view.querySelectorAll(".agent-thinking").length).toBe(0);
    expect(view.querySelectorAll("details").length).toBe(folds.length);
    expect(view.textContent).toContain("最终回答");
  });

  it("mounts only the live tail fold's rows while the long turn streams", () => {
    // Streaming through a work round: the tail fold is open and draws its
    // steps; the earlier folds are collapsed and their bodies are not mounted.
    const entries: ChatEntry[] = [
      { role: "user", text: "做一个推理引擎教程", at: 0, items: null },
      oneLongRun(95, true, false),
    ];
    const view = mount(entries, true);

    const folds = view.querySelectorAll<HTMLDetailsElement>("details.agent-turn-work");
    expect(folds.length).toBe(Math.ceil(95 / WORK_BLOCK_MAX_STEPS));
    const open = Array.from(folds).filter((fold) => fold.open);
    expect(open.length).toBe(1);
    // The open fold is the live tail chunk: at most WORK_BLOCK_MAX_STEPS rows.
    const rows = open[0]!.querySelectorAll(".agent-tool, .agent-thinking");
    expect(rows.length).toBe(7);
    expect(rows.length).toBeLessThanOrEqual(WORK_BLOCK_MAX_STEPS);
    // No row from an earlier fold (steps 0..87) is mounted: the body holds
    // exactly the tail chunk's 4 thinking rows and 3 tool rows.
    expect(view.querySelectorAll(".agent-thinking").length).toBe(4);
    expect(view.querySelectorAll(".agent-tool").length).toBe(3);
    expect(view.textContent).not.toContain("想 0");
    expect(view.textContent).toContain("step-89");
  });

  it("renders the row's closing footer once, in the tail slice", () => {
    const blocks = 12;
    const entries: ChatEntry[] = [
      { role: "user", text: "问", at: 0, items: null },
      alternatingTurn(blocks),
    ];
    const view = mount(entries);
    // Two units cover this turn (user row + first slice, then the tail slice).
    expect(view.querySelectorAll(".agent-unit").length).toBe(2);
    expect(view.querySelectorAll(".agent-turn-work").length).toBe(blocks / 2);
    expect(view.querySelectorAll(".agent-msg-actions").length).toBe(1);
    expect(view.textContent).toContain(`段落 ${blocks - 2}`);
  });
});
