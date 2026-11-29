/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import type { Completion } from "@codemirror/autocomplete";
import { startCompletion } from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { suggestCompletion } from "./completionUi";

/**
 * Tab accepts the open suggestion, as in VSCode, and indents only when no
 * suggestion is open. Both halves matter: a Tab binding alone would break
 * indentation, and `indentWithTab` alone (the state before this feature) made
 * Tab ignore the popup entirely.
 */

function mount(options: Completion[], doc = ""): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [
        suggestCompletion({
          // Replace the word being typed, as the LSP source does.
          override: [
            (context) => ({ from: context.matchBefore(/\w*/)?.from ?? context.pos, options }),
          ],
        }),
        // The real editor's indentation binding — the one Tab must lose to
        // while a completion is open.
        keymap.of([indentWithTab]),
      ],
    }),
  });
  view.focus();
  return view;
}

/** A real keydown on the editor's content DOM; true when a binding consumed it. */
function pressTab(view: EditorView): boolean {
  const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * The source runs on a 50ms debounce after an explicit start, and CodeMirror
 * refuses an accept within `interactionDelay` (75ms) of the popup opening —
 * its guard against a keystroke and a Tab landing in the same breath.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 220));
}

describe("Tab in the completion widget", () => {
  it("accepts the selected suggestion", async () => {
    const view = mount([{ label: "torch", type: "namespace" }], "tor");
    startCompletion(view);
    await settle();
    expect(view.state.doc.toString()).toBe("tor");

    expect(pressTab(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("to" + "rch");
    // The popup is gone after accepting: one completion, one use.
    expect(view.dom.querySelector(".cm-tooltip-autocomplete")).toBeNull();
    view.destroy();
  });

  it("still indents when no suggestion is open", () => {
    const view = mount([{ label: "torch" }], "x = 1");
    expect(view.state.doc.toString()).toBe("x = 1");
    pressTab(view);
    expect(view.state.doc.toString()).toBe("  x = 1");
    view.destroy();
  });
});
