/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentForkPopup, type ForkComposer } from "./AgentForkPopup";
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

async function mount(
  onClose: () => void,
  holdEscape = false,
  composerRef?: { readonly current: ForkComposer | null },
): Promise<HTMLDivElement> {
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
    root.render(
      createElement(AgentForkPopup, { conv, holdEscape, composerRef, onClose, children }),
    );
  });
  return host;
}

/** A composer whose editor is a DOM node plus a mutable vim mode. */
function fakeComposer(mode: "normal" | "insert" | "visual" | null) {
  const contentDOM = document.createElement("div");
  contentDOM.tabIndex = 0;
  document.body.append(contentDOM);
  hosts.push(contentDOM);
  const state = { mode };
  return {
    state,
    ref: {
      get current(): ForkComposer | null {
        return {
          view: () => ({ contentDOM }),
          mode: () => state.mode,
        };
      },
    },
    contentDOM,
  };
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

  it("keeps Esc for the composer in vim insert and visual modes", async () => {
    let closes = 0;
    const { state, ref, contentDOM } = fakeComposer("insert");
    const host = await mount(() => closes++, false, ref);
    const popup = host.querySelector(".agent-fork-pop");
    if (!(popup instanceof HTMLElement)) throw new Error("popup missing");
    popup.append(contentDOM);
    const escaped = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => contentDOM.dispatchEvent(event));
      return event;
    };
    // insert: Esc belongs to vim (leaving the mode), the popup stays open.
    const insertEsc = escaped("Escape");
    expect(insertEsc.defaultPrevented).toBe(false);
    expect(closes).toBe(0);
    // visual: same, Esc exits visual mode.
    state.mode = "visual";
    press(contentDOM, "Escape");
    expect(closes).toBe(0);
    // normal: Esc collapses the popup.
    state.mode = "normal";
    press(contentDOM, "Escape");
    expect(closes).toBe(1);
  });

  it("closes on Esc outside the composer even in vim insert mode", async () => {
    let closes = 0;
    const { ref, contentDOM } = fakeComposer("insert");
    const host = await mount(() => closes++, false, ref);
    const popup = host.querySelector(".agent-fork-pop");
    if (!(popup instanceof HTMLElement)) throw new Error("popup missing");
    popup.append(contentDOM);
    const input = host.querySelector("[data-input]");
    if (!(input instanceof HTMLInputElement)) throw new Error("input missing");
    press(input, "Escape");
    expect(closes).toBe(1);
  });

  it("closes on Esc in the composer when vim is off", async () => {
    let closes = 0;
    const { ref, contentDOM } = fakeComposer(null);
    const host = await mount(() => closes++, false, ref);
    const popup = host.querySelector(".agent-fork-pop");
    if (!(popup instanceof HTMLElement)) throw new Error("popup missing");
    popup.append(contentDOM);
    press(contentDOM, "Escape");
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
