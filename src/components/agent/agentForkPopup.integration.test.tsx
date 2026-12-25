/**
 * @vitest-environment jsdom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentForkPopup } from "./AgentForkPopup";
import type { Conv } from "./model";

/**
 * The side-question popup's keyboard contract through the real DOM path:
 * one Esc closes the popup whatever vim mode its composer is in, while an
 * inner capture handler (the completion popup closing on Esc) keeps that Esc
 * for itself first.
 */

const hosts: HTMLElement[] = [];
const roots: Root[] = [];
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const conv: Conv = {
  key: "aux-1",
  sessionId: null,
  entries: [],
  label: "↳ 旁问",
  parent: "main",
  basedOn: "刚才那句话",
  forkAt: 1,
  titleSource: "first-message",
  mcpErrors: [],
  transcriptPath: null,
  sessionFileId: null,
  model: null,
  selection: null,
  usage: null,
  compacting: null,
  todos: [],
  goal: null,
};

async function mount(
  onClose: () => void,
  opts: { holdEscape?: boolean; scopeRef?: { readonly current: HTMLElement | null } } = {},
): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    const children: ReactNode[] = [
      createElement("input", { "data-input": true }),
      createElement("div", {
        "data-consumer": true,
        onKeyDownCapture: (event: React.KeyboardEvent) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
          }
        },
      }),
      createElement("div", {
        "data-vim": true,
        onKeyDown: (event: React.KeyboardEvent) => {
          if (event.key === "Escape") event.stopPropagation();
        },
      }),
    ];
    root.render(
      createElement(AgentForkPopup, {
        conv,
        holdEscape: opts.holdEscape ?? false,
        scopeRef: opts.scopeRef,
        onClose,
        children,
      }),
    );
  });
  return host;
}

function press(target: Element, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.remove();
});

describe("the side-question popup closes on one Esc", () => {
  it("closes when Esc is pressed in its composer and ignores other keys", async () => {
    let closes = 0;
    const host = await mount(() => closes++);
    const input = host.querySelector("[data-input]");
    if (!(input instanceof HTMLInputElement)) throw new Error("input missing");
    press(input, "a");
    press(input, "Enter");
    expect(closes).toBe(0);
    press(input, "Escape");
    expect(closes).toBe(1);
  });

  it("closes on the first Esc even when the composer is in vim insert mode", async () => {
    // The popup opens insert-ready; Esc must close the popup, not silently
    // switch the composer to normal mode and leave the popup open.
    let closes = 0;
    const host = await mount(() => closes++);
    const vim = host.querySelector("[data-vim]");
    if (!(vim instanceof HTMLElement)) throw new Error("vim target missing");
    press(vim, "Escape");
    expect(closes).toBe(1);
  });

  it("lets an inner capture handler consume Esc first (completion popup)", async () => {
    let closes = 0;
    const host = await mount(() => closes++, { holdEscape: true });
    const consumer = host.querySelector("[data-consumer]");
    if (!(consumer instanceof HTMLElement)) throw new Error("consumer missing");
    press(consumer, "Escape");
    expect(closes).toBe(0);
    // A focus outside that handler still bubbles up and collapses the popup.
    const input = host.querySelector("[data-input]");
    if (!(input instanceof HTMLInputElement)) throw new Error("input missing");
    press(input, "Escape");
    expect(closes).toBe(1);
  });

  it("closes on Esc pressed in the agent panel behind the popup, and leaves Esc elsewhere alone", async () => {
    const scope = document.createElement("div");
    document.body.append(scope);
    hosts.push(scope);
    const mainInput = document.createElement("input");
    scope.append(mainInput);
    const outside = document.createElement("input");
    document.body.append(outside);
    hosts.push(outside);
    let closes = 0;
    await mount(() => closes++, { scopeRef: { current: scope } });
    press(outside, "Escape");
    expect(closes).toBe(0);
    press(mainInput, "Escape");
    expect(closes).toBe(1);
  });

  it("the close button collapses it too", async () => {
    let closes = 0;
    const host = await mount(() => closes++);
    const button = host.querySelector(".agent-fork-close");
    if (!(button instanceof HTMLButtonElement)) throw new Error("close button missing");
    act(() => button.click());
    expect(closes).toBe(1);
  });
});
