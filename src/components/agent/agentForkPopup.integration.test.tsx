/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentForkPopup } from "./AgentForkPopup";
import type { Conv } from "./model";

/**
 * The side-question popup's keyboard contract through the real DOM path:
 * Esc anywhere in the popup collapses it, while a capture handler inside the
 * composer (the completion popup closing on Esc) keeps that Esc for itself.
 */

const hosts: HTMLDivElement[] = [];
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

async function mount(onClose: () => void, holdEscape = false): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    const { children } = {
      children: [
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
      ],
    };
    root.render(createElement(AgentForkPopup, { conv, holdEscape, onClose, children }));
  });
  return host;
}

function press(target: Element, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe("the side-question popup closes on Esc", () => {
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

  it("lets an inner capture handler consume Esc first (completion popup)", async () => {
    let closes = 0;
    const host = await mount(() => closes++, true);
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

  it("the close button collapses it too", async () => {
    let closes = 0;
    const host = await mount(() => closes++);
    const button = host.querySelector(".agent-fork-close");
    if (!(button instanceof HTMLButtonElement)) throw new Error("close button missing");
    act(() => button.click());
    expect(closes).toBe(1);
  });
});
