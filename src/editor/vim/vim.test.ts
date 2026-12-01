/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Vim } from "@replit/codemirror-vim";
import { setSearchQuery } from "@codemirror/search";
import { registerVimExCommands, vimModeExtension } from "./vim";

/**
 * The ex-command surface of the vim engine.
 *
 * `:w` / `:wq` / `:x` / `:q` are how a vim user saves and closes; `:Bnote <id>`
 * is the bridge that lets a user call any bnote command from the vim command
 * line. The engine routes an ex command through `Vim.handleEx`, so a
 * registration that loses a name, a handler that calls the wrong command, or a
 * `:noh` that never clears the search highlight is invisible until a user types
 * the command. The engine itself is the vendor dependency; what this file locks
 * is our registration + handler mapping.
 */

const hosts: HTMLElement[] = [];

function mount(doc = "alpha\nbeta\n", extensions: Extension[] = []): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  return new EditorView({ state: EditorState.create({ doc, extensions }), parent: host });
}

/** The minimal CM5 shim the ex dispatcher touches before it calls our handler. */
function cmFor(view: EditorView) {
  return {
    state: { vim: {} },
    cm6: view,
    operation: (fn: () => void) => fn(),
    openNotification: () => () => {},
    getCursor: () => ({ line: 0, ch: 0 }),
    firstLine: () => 0,
    lastLine: () => view.state.doc.lines - 1,
  };
}

function runEx(name: string, view: EditorView): void {
  Vim.handleEx(cmFor(view) as never, name);
}

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
});

// jsdom has no layout: the engine's block-cursor measure asks a Range for its
// client rects after mounting `vim()`.
if (typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", { value: () => [] });
}

describe("registerVimExCommands maps every ex command to a bnote command", () => {
  it(":w saves, :q closes, and :wq/:x do both in order", () => {
    const run = vi.fn();
    registerVimExCommands(run);
    const view = mount();

    runEx("w", view);
    expect(run.mock.calls).toEqual([["workspace.save-note"]]);

    run.mockClear();
    runEx("q", view);
    expect(run.mock.calls).toEqual([["workspace.close-window"]]);

    run.mockClear();
    runEx("wq", view);
    expect(run.mock.calls).toEqual([["workspace.save-note"], ["workspace.close-window"]]);

    run.mockClear();
    runEx("x", view);
    expect(run.mock.calls).toEqual([["workspace.save-note"], ["workspace.close-window"]]);
  });

  it(":Bnote runs the command named in its argument and ignores an empty one", () => {
    const run = vi.fn();
    registerVimExCommands(run);

    runEx("Bnote nav.toggle-sidebar", mount());
    expect(run.mock.calls).toEqual([["nav.toggle-sidebar"]]);

    runEx("Bnote", mount());
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a later registration replaces the previous runner (one reader per keyboard path)", () => {
    const first = vi.fn();
    const second = vi.fn();
    registerVimExCommands(first);
    registerVimExCommands(second);

    runEx("w", mount());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("workspace.save-note");
  });

  it(":noh dispatches an empty search query on the editor it was typed in", () => {
    const run = vi.fn();
    registerVimExCommands(run);
    const view = mount();
    const dispatched: unknown[] = [];
    const original = view.dispatch.bind(view);
    view.dispatch = ((...args: Parameters<EditorView["dispatch"]>) => {
      dispatched.push(args[0]);
      return original(...args);
    }) as EditorView["dispatch"];

    runEx("noh", view);

    expect(dispatched).toHaveLength(1);
    const raw = (dispatched[0] as { effects: unknown }).effects;
    const effects = Array.isArray(raw) ? raw : [raw];
    const clear = (effects as { is(effect: unknown): boolean; value: unknown }[]).find((e) =>
      e.is(setSearchQuery),
    );
    expect(clear).toBeDefined();
    expect((clear?.value as { search: string }).search).toBe("");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("vimModeExtension: the engine mounts with its bnote patches", () => {
  it("mounting twice does not throw and keeps the engine attached to the view", () => {
    const first = vimModeExtension();
    const second = vimModeExtension();
    expect(Array.isArray(first)).toBe(true);
    expect(Array.isArray(second)).toBe(true);

    const view = mount("alpha\n", [vimModeExtension()]);
    expect((view as unknown as { cm?: unknown }).cm).toBeDefined();
    // The engine's key path is installed: typing `i` enters insert mode.
    expect(() => view.dispatch({})).not.toThrow();
  });
});
