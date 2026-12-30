/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import {
  createEditor,
  loadDocument,
  reconfigureEditable,
  reconfigureLivePreview,
  reconfigureTypewriter,
  reloadDocument,
} from "./setup";
import { documentPath } from "./docPath";
import { blockDecorationsField } from "./livePreview";
import { useAppStore } from "@/state/appStore";
import { DEFAULT_MAIN_COLUMNS } from "@/study/layoutModel";
import { currentVimMode } from "./vim/vim";

/**
 * The editor instance lifecycle (setup.ts).
 *
 * The pieces locked here are the ones a file switch goes through:
 *  - `loadDocument` replaces the document AND its path, then restores the
 *    compartments (setState clears them), so vim / typewriter / live preview
 *    survive a switch instead of silently turning off;
 *  - `reloadDocument` keeps the selection and scroll position as far as the
 *    new document allows (an external edit must not throw the caret away);
 *  - the reconfigure functions are the single switch for each compartment;
 *  - a view not created by `createEditor` has no cached extension list, so
 *    loadDocument must leave it alone rather than install a second editor's
 *    callbacks.
 */

const hosts: HTMLElement[] = [];

// jsdom has no layout: CodeMirror's measure cycle asks a Range for client
// rects, which jsdom does not implement.
if (typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", { value: () => [] });
}

/** jsdom has no ResizeObserver; typewriter's plugin constructs one, and its
 *  destroy disconnects it before removing the reserve properties. An inert
 *  stub keeps both lifecycle halves reachable. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function host(): HTMLElement {
  const el = document.createElement("div");
  document.body.append(el);
  hosts.push(el);
  return el;
}

function settings(overrides: Partial<ReturnType<typeof useAppStore.getState>["settings"]> = {}) {
  return { ...useAppStore.getState().settings, ...overrides };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "ResizeObserver", {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
  useAppStore.setState({
    settings: settings({
      vim: false,
      livePreview: true,
      typewriter: false,
      typewriterPosition: 0.5,
      autoNumberHeadings: false,
    }),
  });
});

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
  vi.restoreAllMocks();
});

describe("reconfigureEditable: read-only is a pane state, not a document state", () => {
  afterEach(() => {
    useAppStore.setState({ mode: "notes", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });
  });

  it("flips the facet and the content DOM without touching the document", () => {
    const view = createEditor(host(), "alpha\n", {
      onDocChanged: () => {},
      onCursorMoved: () => {},
    });
    expect(view.state.facet(EditorView.editable)).toBe(true);
    reconfigureEditable(view, false);
    expect(view.state.facet(EditorView.editable)).toBe(false);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");
    expect(view.state.doc.toString()).toBe("alpha\n");
    reconfigureEditable(view, true);
    expect(view.state.facet(EditorView.editable)).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("true");
  });

  it("a file switch restores the read-only state of a side notes pane", () => {
    // setState (loadDocument) rebuilds every compartment from its initial
    // value; the restore path must re-read the arrangement or the preview
    // becomes typable on the next note.
    const view = createEditor(host(), "alpha\n", {
      onDocChanged: () => {},
      onCursorMoved: () => {},
    });
    useAppStore.setState({ mode: "study", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });
    loadDocument(view, "beta\n");
    expect(view.state.facet(EditorView.editable)).toBe(false);
    useAppStore.setState({ mainColumns: { ...DEFAULT_MAIN_COLUMNS, study: "notes" } });
    loadDocument(view, "gamma\n");
    expect(view.state.facet(EditorView.editable)).toBe(true);
  });
});

describe("createEditor: the callback wiring", () => {
  it("a document change and a cursor move reach the caller's callbacks, a no-op transaction reaches neither", () => {
    const onDocChanged = vi.fn();
    const onCursorMoved = vi.fn();
    const view = createEditor(host(), "alpha\nbeta\n", { onDocChanged, onCursorMoved });

    view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(onDocChanged).toHaveBeenCalledTimes(1);
    expect(onCursorMoved).toHaveBeenCalledTimes(1);

    view.dispatch({});
    expect(onDocChanged).toHaveBeenCalledTimes(1);

    view.dispatch({ selection: EditorSelection.cursor(2) });
    expect(onCursorMoved).toHaveBeenCalledTimes(2);
  });

  it("the creation path is readable as part of the first state", () => {
    const view = createEditor(
      host(),
      "alpha\n",
      { onDocChanged: () => {}, onCursorMoved: () => {} },
      {
        docPath: "/vault/a.md",
      },
    );
    expect(documentPath(view.state)).toBe("/vault/a.md");
  });
});

describe("loadDocument: a file switch keeps the configuration", () => {
  it("replaces the document and the path while the callbacks stay on the same view", () => {
    const onDocChanged = vi.fn();
    const view = createEditor(
      host(),
      "old\n",
      { onDocChanged, onCursorMoved: () => {} },
      {
        docPath: "/vault/old.md",
      },
    );

    loadDocument(view, "new\n", "/vault/new.md");

    expect(view.state.doc.toString()).toBe("new\n");
    expect(documentPath(view.state)).toBe("/vault/new.md");
    view.dispatch({ changes: { from: 0, insert: "!" } });
    expect(onDocChanged).toHaveBeenCalledTimes(1);
  });

  it("the compartments survive the setState: vim, typewriter and live preview come back", () => {
    useAppStore.setState({
      settings: settings({ vim: true, typewriter: true, livePreview: false }),
    });
    const view = createEditor(host(), "old\n", { onDocChanged: () => {}, onCursorMoved: () => {} });

    loadDocument(view, "new\n", "/vault/new.md");

    // live preview off means its block decorations field is not installed.
    expect(view.state.field(blockDecorationsField, false)).toBeUndefined();
    // typewriter is on: its reserve landed on the scroll container.
    expect(view.scrollDOM.style.getPropertyValue("--typewriter-top")).not.toBe("");
    // the vim engine is mounted and reads normal mode.
    expect(currentVimMode(view)).toBe("normal");
  });

  it("a view that createEditor did not build is left untouched (no second editor's callbacks)", () => {
    const view = new EditorView({ doc: "", parent: host() });
    loadDocument(view, "new\n", "/vault/new.md");
    expect(view.state.doc.toString()).toBe("");
  });

  it("is one state commit: the path, the primed tree and the restored caret are all in the new state", () => {
    const view = createEditor(host(), "old\n", { onDocChanged: () => {}, onCursorMoved: () => {} });
    // Longer than the language field's initial 3000-char viewport: the tree
    // spans the whole document only if loadDocument primed it before setState.
    const doc = Array.from(
      { length: 150 },
      (_, i) => `# heading ${i}\n\nparagraph ${i} text.\n`,
    ).join("");
    const dispatch = vi.spyOn(view, "dispatch");

    loadDocument(view, doc, "/vault/big.md", EditorSelection.single(12));

    expect(view.state.doc.toString()).toBe(doc);
    expect(documentPath(view.state)).toBe("/vault/big.md");
    expect(syntaxTree(view.state).length).toBe(doc.length);
    expect(view.state.selection.main.head).toBe(12);
    // No follow-up transaction (compartment restore, path effect, caret
    // restore): the state handed to the view is already the final one.
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("reloadDocument: external content keeps the caret where the document allows", () => {
  it("keeps the selection when the reloaded document is long enough", () => {
    const view = createEditor(
      host(),
      "alpha\nbeta\ngamma\n",
      {
        onDocChanged: () => {},
        onCursorMoved: () => {},
      },
      { docPath: "/vault/a.md" },
    );
    view.dispatch({ selection: EditorSelection.range(2, 5) });

    reloadDocument(view, "ALPHA\nBETA\nGAMMA\n", "/vault/a.md");

    expect(view.state.doc.toString()).toBe("ALPHA\nBETA\nGAMMA\n");
    expect(view.state.selection.main.from).toBe(2);
    expect(view.state.selection.main.to).toBe(5);
  });

  it("clamps a caret past the end of the shorter document instead of throwing", () => {
    const view = createEditor(host(), "a long document\nsecond line\n", {
      onDocChanged: () => {},
      onCursorMoved: () => {},
    });
    view.dispatch({ selection: EditorSelection.cursor(16) });

    reloadDocument(view, "short\n", null);

    expect(view.state.doc.toString()).toBe("short\n");
    expect(view.state.selection.main.head).toBe("short\n".length);
  });
});

describe("the compartment reconfigure functions are the single switch", () => {
  function mount() {
    return createEditor(host(), "alpha\nbeta\n", {
      onDocChanged: () => {},
      onCursorMoved: () => {},
    });
  }

  it("live preview flips its block decoration field on and off", () => {
    const view = mount();
    expect(view.state.field(blockDecorationsField, false)).not.toBeNull();

    reconfigureLivePreview(view, false);
    expect(view.state.field(blockDecorationsField, false)).toBeUndefined();

    reconfigureLivePreview(view, true);
    expect(view.state.field(blockDecorationsField, false)).not.toBeNull();
  });

  it("typewriter mounts and removes the reserve with the setting", () => {
    const view = mount();
    reconfigureTypewriter(view, true);
    expect(view.scrollDOM.style.getPropertyValue("--typewriter-top")).not.toBe("");

    reconfigureTypewriter(view, false);
    expect(view.scrollDOM.style.getPropertyValue("--typewriter-top")).toBe("");
  });
});

describe("the Enter binding: a matrix row break is inserted at the caret", () => {
  it("plain Enter inside a block-math matrix inserts the row separator", () => {
    const doc = "$$\n\\begin{pmatrix}\na & b\n\\end{pmatrix}\n$$";
    const view = createEditor(host(), doc, { onDocChanged: () => {}, onCursorMoved: () => {} });
    const line = view.state.doc.line(3);
    view.dispatch({ selection: EditorSelection.cursor(line.from + 1) });

    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    expect(view.state.doc.line(3).text).toContain("\\\\");
  });
});

describe("the auto-heading-numbering listener", () => {
  function numbered(doc: string) {
    useAppStore.setState({
      settings: settings({ autoNumberHeadings: true }),
    });
    return createEditor(host(), doc, { onDocChanged: () => {}, onCursorMoved: () => {} });
  }

  it("a document edit renumbers the headings once, in a microtask", async () => {
    const view = numbered("# 标题\n");
    view.dispatch({ changes: { from: 2, insert: "新" } });
    // The renumbering is queued as a microtask (a direct dispatch inside the
    // updateListener is forbidden).
    expect(view.state.doc.line(1).text).toBe("# 新标题");
    await Promise.resolve();
    expect(view.state.doc.line(1).text).toBe("# 1 新标题");
  });

  it("undo/redo transactions never trigger it (otherwise undo could not revert the numbering)", async () => {
    const view = numbered("# 标题\n");
    view.dispatch({ changes: { from: 2, insert: "新" }, userEvent: "undo" });
    await Promise.resolve();
    expect(view.state.doc.line(1).text).toBe("# 新标题");
  });

  it("a destroyed view is dropped by the queued microtask instead of writing blindly", async () => {
    const view = numbered("# 标题\n");
    view.dispatch({ changes: { from: 2, insert: "新" } });
    view.destroy();
    await Promise.resolve();
    // Nothing to assert on the destroyed view; reaching here without a throw
    // is the contract (the guard proves the view is still current).
    expect(true).toBe(true);
  });
});
