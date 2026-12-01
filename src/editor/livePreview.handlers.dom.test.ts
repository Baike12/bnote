/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import { configureLivePreview, hooks, livePreviewExtension } from "./livePreview";
import { mathBodySpan, mathRegions } from "./context";
import { docPathField } from "./docPath";
import { useAppStore } from "@/state/appStore";
import { todayStamp } from "@/lib/todoStamp";

/**
 * The click surface of live preview (livePreview.ts's mousedown handler).
 *
 * Every rendered construct is a DOM element the user can click, and each one
 * maps to a different action: a callout boundary returns to its source line, a
 * rendered formula reopens its source (body start/end by horizontal half for
 * inline math, the clicked line for a block), a task marker toggles the
 * checkbox together with its done stamp, and wiki/external links and drawing
 * previews hand off to the app hooks. A handler that resolves the wrong
 * position or forgets preventDefault is invisible until the user clicks.
 */

const HEAD = "head\n";
const hosts: HTMLElement[] = [];

function mount(body: string, cursor = 0): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const state = EditorState.create({
    doc: HEAD + body,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [GFM] }),
      docPathField,
      livePreviewExtension(),
    ] as Extension[],
    selection: EditorSelection.cursor(cursor),
  });
  ensureSyntaxTree(state, state.doc.length, 10_000);
  return new EditorView({ state, parent: host });
}

function click(el: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
    clientX: 0,
    clientY: 0,
    ...init,
  });
  el.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  useAppStore.setState({ vaultPath: null, flatAssets: [], flatFiles: [] });
  Object.assign(hooks, {
    openWikiLink: undefined,
    openExternalUrl: undefined,
    openDrawing: undefined,
  });
});

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
  vi.restoreAllMocks();
});

describe("callout boundaries return to their source line", () => {
  it("clicking the rendered title puts the caret on the opening marker line", () => {
    const view = mount("::: 定理\n内容\n:::\ntail\n");
    const title = view.contentDOM.querySelector(".cw-callout-title");
    expect(title).not.toBeNull();

    const event = click(title as Element);

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
  });

  it("a titleless callout's cap carries the same source anchor", () => {
    const view = mount(":::\n内容\n:::\ntail\n");
    const edge = view.contentDOM.querySelector(".cw-callout-edge");
    expect(edge).not.toBeNull();
    const event = click(edge as Element);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
  });
});

describe("a rendered inline formula reopens the source at the clicked half", () => {
  it("clicking the right half lands at the end of the formula body", () => {
    const view = mount("$x^2$ tail\n");
    const widget = view.contentDOM.querySelector(".cw-math-inline");
    expect(widget).not.toBeNull();
    const region = mathRegions(view.state)[0];
    const body = mathBodySpan(region);

    const event = click(widget as Element, { clientX: 10 });

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.selection.main.head).toBe(body.to);
  });

  it("clicking the left half lands at the body start", () => {
    const view = mount("$x^2$ tail\n");
    const widget = view.contentDOM.querySelector(".cw-math-inline") as Element;
    const region = mathRegions(view.state)[0];
    const body = mathBodySpan(region);
    // jsdom's rect is all zeros: a negative x is left of the midpoint.
    click(widget, { clientX: -10 });
    expect(view.state.selection.main.head).toBe(body.from);
  });
});

describe("a rendered display formula reopens the source line that was clicked", () => {
  it("clicking a block maps the vertical position inside it to a source line", () => {
    const view = mount("$$\na = 1\nb = 2\n$$\ntail\n");
    const block = view.contentDOM.querySelector(".cw-math-block") as HTMLElement;
    expect(block).not.toBeNull();
    // jsdom has no layout: give the rendered block a height, then click 30%
    // down. The region spans four lines ($$, a, b, $$) — 30% lands on `a`.
    block.getBoundingClientRect = () => ({ top: 0, left: 0, width: 100, height: 100 }) as DOMRect;
    const event = click(block, { clientY: 30, clientX: 0 });
    expect(event.defaultPrevented).toBe(true);
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    expect(line.number).toBe(3);
    expect(line.text).toBe("a = 1");
  });
});

describe("the task marker toggles the checkbox and its done stamp together", () => {
  it("checking adds the ✅ date; unchecking removes it again", () => {
    const view = mount("- [ ] task\n");
    const first = view.contentDOM.querySelector(".md-task");
    expect(first).not.toBeNull();

    const firstClick = click(first as Element);
    expect(firstClick.defaultPrevented).toBe(true);
    const checked = view.state.doc.line(2).text;
    expect(checked).toBe(`- [x] task ✅ ${todayStamp()}`);

    const second = view.contentDOM.querySelector(".md-task");
    expect(second).not.toBeNull();
    click(second as Element);
    expect(view.state.doc.line(2).text).toBe("- [ ] task");
  });

  it("a done stamp typed by hand is removed with the check mark", () => {
    const view = mount("- [x] shipped ✅ 2026-01-02\n");
    const task = view.contentDOM.querySelector(".md-task");
    click(task as Element);
    expect(view.state.doc.line(2).text).toBe("- [ ] shipped");
  });
});

describe("rendered links hand off to the app hooks", () => {
  it("a wikilink opens its target and prevents the default caret placement", () => {
    const openWikiLink = vi.fn();
    configureLivePreview({ openWikiLink });
    const view = mount("[[目标笔记]] tail\n");
    const link = view.contentDOM.querySelector(".md-wikilink");
    expect(link).not.toBeNull();

    const event = click(link as Element);
    expect(event.defaultPrevented).toBe(true);
    expect(openWikiLink).toHaveBeenCalledWith("目标笔记");
  });

  it("an external link resolves its URL and opens it", () => {
    const openExternalUrl = vi.fn();
    configureLivePreview({ openExternalUrl });
    const view = mount("[label](https://example.test/a?b=1) tail\n");
    const link = view.contentDOM.querySelector(".md-link");
    expect(link).not.toBeNull();

    const event = click(link as Element);
    expect(event.defaultPrevented).toBe(true);
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.test/a?b=1");
  });
});

describe("a drawing embed preview opens the canvas", () => {
  it("the image of a ![[x.excalidraw]] embed carries the canvas path and hands it to the hook", () => {
    useAppStore.setState({ vaultPath: "/vault", flatAssets: ["d.excalidraw"] });
    const openDrawing = vi.fn();
    configureLivePreview({ openDrawing });
    const view = mount("![[d.excalidraw]] tail\n");
    const image = view.contentDOM.querySelector(".cw-image") as HTMLElement | null;
    expect(image?.dataset.excalidrawPath).toBeDefined();

    const event = click(image as Element);
    expect(event.defaultPrevented).toBe(true);
    expect(openDrawing).toHaveBeenCalledWith(image?.dataset.excalidrawPath);
  });
});

describe("an event that hits no rendered construct passes through", () => {
  it("clicking plain text triggers no preview action (CM's own selection handling stays in charge)", () => {
    const openWikiLink = vi.fn();
    const openExternalUrl = vi.fn();
    const openDrawing = vi.fn();
    configureLivePreview({ openWikiLink, openExternalUrl, openDrawing });
    const view = mount("普通正文\n");
    const text = view.contentDOM.querySelector(".cm-line") as Element;

    click(text);

    expect(openWikiLink).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(openDrawing).not.toHaveBeenCalled();
  });
});

// The visual source anchor of a block formula is the opening line of the
// region; this keeps the expectation above honest if the marker scan moves.
describe("math region marker line", () => {
  it("a block formula starts on its own opening line", () => {
    const state = EditorState.create({
      doc: HEAD + "$$\na = 1\nb = 2\n$$\ntail\n",
      extensions: [markdown({ base: markdownLanguage, extensions: [GFM] })] as Extension[],
    });
    ensureSyntaxTree(state, state.doc.length, 10_000);
    const region = mathRegions(state)[0];
    expect(state.doc.lineAt(region.from).number).toBe(2);
  });
});
