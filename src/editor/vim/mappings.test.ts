/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { commandMappingKeymap, lookupVimCommand, vimKeyCaptureExtension } from "./vim";
import { registerVimExCommands } from "./vim";
import type { VimMapping } from "./vimrc";

/**
 * The capture-phase key dispatch (mappings.ts).
 *
 * CodeMirror funnels every keymap binding into one handler that runs before
 * the vim engine; a key the engine needs would be eaten by an ordinary
 * binding. In normal/visual mode the engine therefore sees the key first: a
 * command mapping registered by the user (nmap <C-b> :Bnote …) is claimed
 * here, everything else goes to the engine, and insert mode / IME /
 * already-handled events are released to the CM keymap chain. The vendor
 * engine is stubbed at its boundary (`view.cm.state.vim` and `vimPlugin` are
 * the exact objects the production code reads).
 */

const hosts: HTMLElement[] = [];
const run = vi.fn();

beforeEach(() => {
  run.mockReset();
  registerVimExCommands(run);
});

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
});

type FakeEngine = { insertMode?: boolean; visualMode?: boolean };

function mount(extensions: Extension[], vim: FakeEngine | null): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const view = new EditorView({
    state: EditorState.create({ doc: "alpha\nbeta\n", extensions }),
    parent: host,
  });
  if (vim) {
    (view as unknown as { cm: unknown }).cm = { state: { vim } };
  }
  return view;
}

function keydown(
  view: EditorView,
  init: KeyboardEventInit,
  target: EventTarget = view.contentDOM,
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

const mapping = (lhs: string, mode: VimMapping["mode"], commandId: string): VimMapping => ({
  lhs,
  rhs: `:Bnote ${commandId}<CR>`,
  mode,
  noremap: false,
  commandId,
});

describe("vimKeyCaptureExtension: the claimed-key path", () => {
  it("a normal-mode command mapping claims the key: the dispatch is prevented and the command runs", () => {
    commandMappingKeymap([mapping("<C-b>", "normal", "nav.toggle-sidebar")]);
    const view = mount([vimKeyCaptureExtension()], { insertMode: false });

    const event = keydown(view, { key: "b", ctrlKey: true });

    expect(run).toHaveBeenCalledWith("nav.toggle-sidebar");
    expect(event.defaultPrevented).toBe(true);
  });

  it("a mapping is looked up by its vim key vocabulary, not by the CM key string", () => {
    commandMappingKeymap([mapping("<C-b>", "normal", "nav.toggle-sidebar")]);
    expect(lookupVimCommand("<C-b>", "normal")).toBe("nav.toggle-sidebar");
    expect(lookupVimCommand("<C-b>", "insert")).toBeUndefined();
  });

  it("insert mode releases the key to the CM keymap chain: the mapping's run() refuses too", () => {
    commandMappingKeymap([mapping("<C-b>", "normal", "nav.toggle-sidebar")]);
    const view = mount(
      [
        vimKeyCaptureExtension(),
        commandMappingKeymap([mapping("<C-b>", "normal", "nav.toggle-sidebar")]),
      ],
      {
        insertMode: true,
      },
    );

    const event = keydown(view, { key: "b", ctrlKey: true }, view.contentDOM);

    expect(run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("the mapping's mode gate is exact: a normal-mode mapping does not fire in visual mode", () => {
    const view = mount([commandMappingKeymap([mapping("<C-b>", "normal", "nav.toggle-sidebar")])], {
      visualMode: true,
      insertMode: false,
    });

    keydown(view, { key: "b", ctrlKey: true }, view.contentDOM);
    expect(run).not.toHaveBeenCalled();
  });

  it("an unbound normal-mode key is handed to the engine's own key path", () => {
    const handleKey = vi.fn();
    const view = mount([vimKeyCaptureExtension()], { insertMode: false });
    (view as unknown as { cm: { state: { vimPlugin: unknown } } }).cm.state.vimPlugin = {
      handleKey,
    };

    keydown(view, { key: "j" });

    expect(run).not.toHaveBeenCalled();
    expect(handleKey).toHaveBeenCalledTimes(1);
  });

  it("no vim engine attached: the capture leaves every key alone", () => {
    const view = mount([vimKeyCaptureExtension()], null);
    const event = keydown(view, { key: "j" });
    expect(event.defaultPrevented).toBe(false);
  });

  it("the guards release the key: a non-content target, IME composition, a dead key and an already-handled event", () => {
    const handleKey = vi.fn();
    const view = mount([vimKeyCaptureExtension()], { insertMode: false });
    (view as unknown as { cm: { state: { vimPlugin: unknown } } }).cm.state.vimPlugin = {
      handleKey,
    };
    const input = document.createElement("input");
    view.dom.append(input);

    keydown(view, { key: "j" }, input); // the vim panel's input, not the editor
    keydown(view, { key: "j", isComposing: true });
    keydown(view, { key: "Process" });
    // An event another handler already claimed (the snippet Tab, the LaTeX
    // Backspace) must never reach the engine a second time.
    const upstream = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "j" });
    upstream.preventDefault();
    view.contentDOM.dispatchEvent(upstream);

    expect(handleKey).not.toHaveBeenCalled();
  });
});
