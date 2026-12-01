/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  buildSession,
  closeBracketSkip,
  getSession,
  setSession,
  snippetsExtension,
  tryAutoExpand,
} from "./extension";
import { parseReplacement } from "./engine";

/**
 * The DOM-facing wiring of the snippet extension: the input handler, the
 * closing-bracket listener and the vim/IME composition listener. The pure
 * decisions (planTab, planTabout, closeBracketSkip, autoFraction) are locked
 * in their own files; what is not otherwise reachable is that these listeners
 * are actually installed on the editor and run in the right order.
 *
 * A real EditorView in jsdom drives the real transactions; the facets and
 * handlers are called exactly the way CodeMirror calls them in the browser.
 */

const hosts: HTMLElement[] = [];

// jsdom has no layout: CodeMirror's measure cycle asks a Range for client
// rects, which jsdom does not implement.
if (typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", { value: () => [] });
}

function mount(doc: string, cursor = doc.length): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: [snippetsExtension()],
    }),
    parent: host,
  });
}

function withSession(view: EditorView, session: NonNullable<ReturnType<typeof buildSession>>) {
  view.dispatch({ effects: setSession.of(session) });
}

beforeEach(() => {
  // jsdom has no layout; the extension reads no geometry in these paths.
});

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the input handler performs the insertion itself, then looks for a trigger", () => {
  it("a trigger character is inserted once and expanded (the handler claims the input)", () => {
    const view = mount("$$silu(x)=1");
    const handler = view.state.facet(EditorView.inputHandler)[0];
    expect(handler).toBeDefined();

    const claimed = handler(view, view.state.doc.length, view.state.doc.length, "/", () =>
      view.state.update({}),
    );

    expect(claimed).toBe(true);
    expect(view.state.doc.toString()).toBe("$$silu(x)=\\frac{1}{}");
  });

  it("a newline and a multi-character commit are released to the default path", () => {
    const view = mount("body");
    const handler = view.state.facet(EditorView.inputHandler)[0];
    expect(handler(view, 4, 4, "\n", () => view.state.update({}))).toBe(false);
    expect(handler(view, 4, 4, "abc", () => view.state.update({}))).toBe(false);
    // No insertion happened on the released path.
    expect(view.state.doc.toString()).toBe("body");
  });

  it("a composition input is released to the IME (the handler refuses while composing)", () => {
    const view = mount("body");
    Object.defineProperty(view, "composing", { configurable: true, value: true });
    const handler = view.state.facet(EditorView.inputHandler)[0];
    expect(handler(view, 4, 4, "x", () => view.state.update({}))).toBe(false);
    expect(view.state.doc.toString()).toBe("body");
  });
});

describe("the closing-bracket listener turns a typed bracket facing the same bracket into a Tab step", () => {
  function bracketSession() {
    // Two tab stops: `$1` inside the brackets and `$2` after them.
    return buildSession(0, parseReplacement("($1)$2", [], null));
  }

  it("typing `)` when the caret faces `)` removes the duplicate and advances the session", () => {
    const view = mount("()", 1);
    const session = bracketSession();
    expect(session).not.toBeNull();
    withSession(view, session as NonNullable<typeof session>);

    view.dispatch({
      changes: { from: 1, insert: ")" },
      selection: { anchor: 2 },
      userEvent: "input.type",
    });

    // The character the user typed was undone; the caret advanced to the
    // session's next stop (after the closing bracket) rather than staying
    // after an inserted duplicate.
    expect(view.state.doc.toString()).toBe("()");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("without a session the typed bracket stays (the listener declines)", () => {
    const view = mount("()", 1);
    view.dispatch({
      changes: { from: 1, insert: ")" },
      selection: { anchor: 2 },
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("())");
  });

  it("a transaction with more than one change is not a single keypress and is ignored", () => {
    const view = mount("()\n\nab", 1);
    view.dispatch({
      changes: [
        { from: 1, insert: ")" },
        { from: 6, insert: ")" },
      ],
      selection: { anchor: 4 },
      userEvent: "input.type",
    });
    // Both inserts landed, no bracket-skip deletion followed.
    expect(view.state.doc.toString()).toBe("())\n\nab)");
  });

  it("a transaction that is not user input (a programmatic edit) is ignored", () => {
    const view = mount("()", 1);
    withSession(view, bracketSession() as NonNullable<ReturnType<typeof buildSession>>);
    view.dispatch({ changes: { from: 1, insert: ")" }, selection: { anchor: 2 } });
    expect(view.state.doc.toString()).toBe("())");
  });

  it("closeBracketSkip itself declines when the bracket does not face the same character", () => {
    const view = mount("(x)", 2);
    const session = bracketSession() as NonNullable<ReturnType<typeof buildSession>>;
    withSession(view, session);
    const before = view.state;
    expect(closeBracketSkip(view, before, { from: 2, to: 2, insert: "]" }, 3)).toBe(false);
  });
});

describe("the vim/IME composition listener expands typed triggers and defers IME fractions", () => {
  it("a vim-typed trigger (input.type.compose) expands through the same path", () => {
    const view = mount("$$a+b");
    const at = view.state.doc.length;

    view.dispatch({
      changes: { from: at, insert: "/" },
      selection: { anchor: at + 1 },
      userEvent: "input.type.compose",
    });

    expect(view.state.doc.toString()).toContain("\\frac{b}{}");
  });

  it("a composition commit that ends in / while composing is deferred until the composition ends", () => {
    vi.useFakeTimers();
    const view = mount("$$a+b");
    const at = view.state.doc.length;
    // The composition flag is a native read; shadow it for the test.
    const defineComposing = (value: boolean) =>
      Object.defineProperty(view, "composing", { configurable: true, value });
    defineComposing(true);

    view.dispatch({
      changes: { from: at, insert: "/" },
      selection: { anchor: at + 1 },
      userEvent: "input.type.compose",
    });
    // Nothing expands while the composition is still active.
    expect(view.state.doc.toString()).toBe("$$a+b/");

    vi.advanceTimersByTime(30); // the tick sees composing and re-schedules
    defineComposing(false);
    vi.advanceTimersByTime(30); // the composition ended: expand now
    expect(view.state.doc.toString()).toContain("\\frac{b}{}");
  });

  it("a composition commit that is not a trigger leaves the document as typed", () => {
    const view = mount("plain");
    const at = view.state.doc.length;
    view.dispatch({
      changes: { from: at, insert: "x" },
      selection: { anchor: at + 1 },
      userEvent: "input.type.compose",
    });
    expect(view.state.doc.toString()).toBe("plainx");
    expect(getSession(view)).toBeNull();
  });
});

describe("the manual and auto expansion entry points agree on the trigger", () => {
  it("tryAutoExpand refuses outside a snippet trigger and starts no session", () => {
    const view = mount("plain text");
    expect(tryAutoExpand(view, "q", null)).toBe(false);
    expect(getSession(view)).toBeNull();
  });
});
