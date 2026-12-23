import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentCards } from "./agentCards";
import { appendThinking, closeThinking, newTurn } from "./model";

/**
 * The work rows of a live turn must not re-render when only the open block
 * grows: a long turn holds dozens of completed thinking blocks, and re-slicing
 * every one of them on each stream delta made the frame cost O(turn text).
 */

const renders = vi.hoisted(() => new Map<string, number>());

vi.mock("./ThinkingBlock", async () => {
  const { createElement: h } = await import("react");
  return {
    ThinkingBlock: (props: { thinking: string; disclosureKey: string }) => {
      renders.set(props.disclosureKey, (renders.get(props.disclosureKey) ?? 0) + 1);
      return h("div", { "data-thinking": props.disclosureKey }, props.thinking);
    },
  };
});

import { TurnSteps } from "./transcriptCards";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  renders.clear();
});

describe("TurnSteps memoization across stream deltas", () => {
  it("a growing open thinking block does not re-render completed blocks", () => {
    const turn = newTurn(1_000);
    appendThinking(turn, "first block", 1_000);
    closeThinking(turn, 1_500);
    appendThinking(turn, "second", 2_000);
    const steps = turn.steps;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const render = () => {
      act(() => {
        root?.render(
          createElement(TurnSteps, {
            turn,
            steps,
            streaming: true,
            rowKey: "c1:1",
            citations: [],
            agents: createAgentCards(),
            onOpenAgent: () => {},
            onStopAgent: () => {},
          }),
        );
      });
    };
    render();
    expect(renders.get("c1:1:think:0")).toBe(1);
    expect(renders.get("c1:1:think:1")).toBe(1);

    appendThinking(turn, " grows", 2_100);
    render();
    expect(renders.get("c1:1:think:0")).toBe(1);
    expect(renders.get("c1:1:think:1")).toBe(2);
    expect(host.querySelector('[data-thinking="c1:1:think:0"]')?.textContent).toBe("first block");
    expect(host.querySelector('[data-thinking="c1:1:think:1"]')?.textContent).toBe("second grows");
  });
});
