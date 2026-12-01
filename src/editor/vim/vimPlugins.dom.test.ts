/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Vim } from "@replit/codemirror-vim";
import { takeVimVisual, vimActiveLine, vimVisualHighlight } from "./vim";

/**
 * The two view plugins that paint vim state: the visual-selection layer
 * (line band + exact range, and the exclusive paint ownership class) and the
 * active-line shade whose visibility is exactly the engine's block-cursor
 * criterion. The pure decoration builders are locked in visualHighlight.test.ts;
 * what is not otherwise reachable is that the plugins install, react to a
 * view update and release their class on destroy.
 *
 * `view.cm` is the exact object `getCM` returns in production (the engine
 * hangs its state there); the fake is the engine boundary, not the module
 * under test.
 */

const hosts: HTMLElement[] = [];

function mount(doc: string, extensions: import("@codemirror/state").Extension[]) {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  return new EditorView({
    state: EditorState.create({ doc, extensions }),
    parent: host,
  });
}

function engineOf(view: EditorView, vim: Record<string, unknown>) {
  (view as unknown as { cm: unknown }).cm = { state: { vim } };
}

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
  vi.restoreAllMocks();
});

describe("vimVisualHighlight: exclusive paint ownership follows the decorations", () => {
  const visualState = {
    visualMode: true,
    visualLine: true,
    sel: { anchor: { line: 0, ch: 0 }, head: { line: 1, ch: 3 } },
  };

  it("a visual selection paints the line band and marks CM's own rectangle as yielded", () => {
    const view = mount("aa\nbb", [vimVisualHighlight()]);
    engineOf(view, visualState);

    // The constructor ran before the engine object existed; any update
    // re-reads it (a real engine attaches at mount).
    view.dispatch({ selection: EditorSelection.cursor(1) });

    expect(view.dom.classList.contains("cm-vimSelPaint")).toBe(true);
    expect(view.contentDOM.querySelectorAll(".cm-vimVisualLine").length).toBe(2);
  });

  it("leaving visual mode removes both the band and the ownership class", () => {
    const view = mount("aa\nbb", [vimVisualHighlight()]);
    engineOf(view, visualState);
    view.dispatch({ selection: EditorSelection.cursor(1) });
    expect(view.dom.classList.contains("cm-vimSelPaint")).toBe(true);

    engineOf(view, { visualMode: false });
    view.dispatch({ selection: EditorSelection.cursor(2) });

    expect(view.dom.classList.contains("cm-vimSelPaint")).toBe(false);
    expect(view.contentDOM.querySelectorAll(".cm-vimVisualLine").length).toBe(0);
  });

  it("destroy releases the class even while a selection was painted", () => {
    const view = mount("aa\nbb", [vimVisualHighlight()]);
    engineOf(view, visualState);
    view.dispatch({ selection: EditorSelection.cursor(1) });
    expect(view.dom.classList.contains("cm-vimSelPaint")).toBe(true);

    view.destroy();
    expect(view.dom.classList.contains("cm-vimSelPaint")).toBe(false);
  });
});

describe("vimActiveLine: the shade follows the block cursor criterion", () => {
  it("normal mode shades the caret line; insert mode emits no shade", () => {
    const view = mount("aa\nbb\ncc", [vimActiveLine()]);
    engineOf(view, { insertMode: false });
    view.dispatch({ selection: EditorSelection.cursor(4) });

    const shaded = view.contentDOM.querySelectorAll(".cm-activeLine");
    expect(shaded.length).toBe(1);
    expect(shaded[0].textContent).toBe("bb");

    engineOf(view, { insertMode: true });
    view.dispatch({ selection: EditorSelection.cursor(1) });
    expect(view.contentDOM.querySelectorAll(".cm-activeLine").length).toBe(0);
  });

  it("replace mode (overwrite) still draws the block cursor, so the shade stays", () => {
    const view = mount("aa\nbb", [vimActiveLine()]);
    (view as unknown as { cm: unknown }).cm = {
      state: { vim: { insertMode: true }, overwrite: true },
    };
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(view.contentDOM.querySelectorAll(".cm-activeLine").length).toBe(1);
  });
});

describe("takeVimVisual: the selection is taken and visual mode is left", () => {
  it("returns the engine selection and exits visual mode without moving the head", () => {
    const exit = vi
      .spyOn(
        Vim as unknown as { exitVisualMode: (cm: unknown, moveHead?: boolean) => void },
        "exitVisualMode",
      )
      .mockImplementation(() => {});
    const view = mount("alpha\nbeta", []);
    const cm = {
      state: {
        vim: {
          visualMode: true,
          visualLine: false,
          sel: { anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 3 } },
        },
      },
    };
    (view as unknown as { cm: unknown }).cm = cm;
    try {
      const selection = takeVimVisual(view);
      expect(selection).toEqual({ text: "lph", from: 1, to: 4 });
      expect(exit).toHaveBeenCalledWith(cm, false);
    } finally {
      exit.mockRestore();
    }
  });

  it("outside visual mode it takes nothing and leaves the engine alone", () => {
    const exit = vi.spyOn(
      Vim as unknown as { exitVisualMode: (cm: unknown, moveHead?: boolean) => void },
      "exitVisualMode",
    );
    const view = mount("alpha", []);
    (view as unknown as { cm: unknown }).cm = { state: { vim: { visualMode: false } } };
    try {
      expect(takeVimVisual(view)).toBeNull();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });
});
