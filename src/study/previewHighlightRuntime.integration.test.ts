import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeLineRects } from "./pdfAnnotations";
import { locateQuote, textPointAt } from "./webAnnotations";
import { previewHighlightRuntime, type PreviewAnchor } from "./previewHighlightRuntime";

/**
 * The highlight runtime of the agent panel's html preview frames. It runs
 * inside the sandboxed iframe and talks to the panel only over the preview
 * channel, so its whole state is exercised here against a jsdom document:
 * applying the parent's list, creating an anchor from a selection, click
 * removal, and the mode's cursor.
 *
 * Geometry (mark rectangles) is stubbed; the real layout is verified in the
 * box scenario.
 */

const FLAG = "__bnotePreview";
const TOKEN = "t1";
const CURSOR = "data:image/png;base64,AA==";

let posted: Record<string, unknown>[] = [];

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function list(...rects: DOMRect[]): DOMRectList {
  const arr = rects as unknown as DOMRectList & DOMRect[];
  Object.defineProperty(arr, "item", { value: (i: number) => rects[i] ?? null });
  return arr;
}

function stubRects(impl: (range: Range) => DOMRectList): void {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    writable: true,
    value(this: Range) {
      return impl(this);
    },
  });
}

function start(): void {
  previewHighlightRuntime({
    flag: FLAG,
    token: TOKEN,
    locateQuote,
    textPointAt,
    mergeLineRects,
    cursorHighlight: CURSOR,
  });
}

function fromParent(data: unknown): void {
  window.dispatchEvent(new MessageEvent("message", { data, source: window }));
}

function anchor(id: string, quote: string, offset = 0): PreviewAnchor {
  return { id, quote, prefix: "", suffix: "", offset, createdAt: 1 };
}

function marks(): HTMLElement[] {
  const host = document.querySelector("#bnote-preview-hl-host");
  if (!host) return [];
  const scope: ParentNode = host.shadowRoot ?? host;
  return Array.from(scope.querySelectorAll<HTMLElement>(".agent-hl-mark"));
}

function lastPosted(): Record<string, unknown> {
  const last = posted[posted.length - 1];
  if (!last) throw new Error("the runtime posted nothing");
  return last;
}

// One runtime per document, like the real frame: it installs window listeners
// that stay for the life of the document, so the tests share one instance and
// reset its state through the channel it is driven by.
beforeAll(() => {
  // Every message the runtime posts is captured (it posts through the same
  // window in jsdom, where the parent is this window).
  window.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || data[FLAG] !== TOKEN) return;
    // What the frame posts carries the list alone; the panel's own message also
    // carries the keys and the mode.
    if (!Array.isArray(data.highlights) || "mode" in data || "keys" in data) return;
    posted.push(data);
  });
  start();
});

beforeEach(() => {
  posted = [];
  vi.useFakeTimers();
  // Let any click suppression of the previous test expire.
  vi.advanceTimersByTime(1000);
  document.body.innerHTML = "<p>这是一段可以被高亮的正文</p><a href='#x'>链接</a>";
  window.getSelection()?.removeAllRanges();
  stubRects((range) =>
    range.toString().includes("高亮") ? list(rect(10, 20, 60, 16)) : list(rect(0, 0, 8, 8)),
  );
  // Reset the shared runtime: no tool, no highlights, no cursor.
  fromParent({ [FLAG]: TOKEN, highlights: [], mode: null });
  posted = [];
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("messages from the panel", () => {
  it("applies the list and the tool mode", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
    expect(marks()).toHaveLength(1);
    expect(document.documentElement.style.cursor).toContain(CURSOR);
  });

  it("draws nothing for anchors the document no longer contains", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "不存在的文字")], mode: null });
    expect(marks()).toHaveLength(0);
    expect(document.documentElement.style.cursor).toBe("");
  });

  it("ignores a message from anyone else or with another token", () => {
    fromParent({ [FLAG]: "other", highlights: [anchor("a", "高亮")], mode: "highlight" });
    fromParent({ [FLAG]: TOKEN, highlights: "not a list" });
    fromParent("text");
    expect(marks()).toHaveLength(0);
    expect(document.documentElement.style.cursor).toBe("");
  });

  it("normalizes the anchors it is given", () => {
    fromParent({
      [FLAG]: TOKEN,
      highlights: [
        { id: "", quote: "高亮" },
        { id: "x", quote: "  " },
        { id: "y", quote: "高亮", prefix: 3, suffix: null, offset: -2, createdAt: "now" },
        null,
        "text",
        { id: "z", quote: 5 },
        { id: 5, quote: "高亮" },
        { id: "w", quote: "高亮", offset: Number.POSITIVE_INFINITY },
      ],
    });
    expect(marks()).toHaveLength(2);
  });

  it("ignores a message that did not come from the panel", () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" },
        source: null,
      }),
    );
    expect(marks()).toHaveLength(0);
  });

  it("uses a constructable stylesheet when the engine has one", () => {
    const scope = globalThis as unknown as { CSSStyleSheet: unknown };
    const original = scope.CSSStyleSheet;
    scope.CSSStyleSheet = class {
      css = "";
      replaceSync(css: string): void {
        this.css = css;
      }
    };
    const doc = document as unknown as { adoptedStyleSheets: unknown[] };
    doc.adoptedStyleSheets = [];
    try {
      fromParent({ [FLAG]: TOKEN, mode: "highlight" });
      expect(doc.adoptedStyleSheets).toHaveLength(1);
      const sheet = doc.adoptedStyleSheets[0] as { css: string };
      expect(sheet.css).toContain(CURSOR);
      expect(document.documentElement.style.cursor).toBe("");
      fromParent({ [FLAG]: TOKEN, mode: null });
      expect(doc.adoptedStyleSheets).toHaveLength(0);
    } finally {
      scope.CSSStyleSheet = original;
      delete (document as unknown as { adoptedStyleSheets?: unknown[] }).adoptedStyleSheets;
    }
  });

  it("turns the tool off again and removes the highlight cursor", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
    fromParent({ [FLAG]: TOKEN, mode: null });
    expect(document.documentElement.style.cursor).toBe("");
  });
});

describe("creating a highlight from a selection", () => {
  function selectQuote(quote: string): void {
    const text = document.querySelector("p")?.firstChild as Text;
    const start = (text.nodeValue ?? "").indexOf(quote);
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + quote.length);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  it("reports the new anchor to the panel and draws it", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    selectQuote("高亮");
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    expect(marks()).toHaveLength(1);
    const sent = lastPosted().highlights as PreviewAnchor[];
    expect(sent).toHaveLength(1);
    expect(sent[0]?.quote).toBe("高亮");
    expect(sent[0]?.prefix).toContain("可以");
  });

  it("accepts a selection whose points are elements", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    const paragraph = document.querySelector("p") as HTMLElement;
    const text = paragraph.firstChild as Text;
    const range = document.createRange();
    range.setStart(paragraph, 0);
    range.setEnd(text, 2);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    expect((lastPosted().highlights as PreviewAnchor[])[0]?.quote).toBe("这是");
  });

  it("does not add the same anchor twice", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    selectQuote("高亮");
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    selectQuote("高亮");
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    expect((lastPosted().highlights as PreviewAnchor[]).length).toBe(1);
  });

  it("stays out of the way while the tool is off", () => {
    selectQuote("高亮");
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    expect(posted).toHaveLength(0);
    expect(marks()).toHaveLength(0);
  });

  it("drops the gesture when the tool was turned off before it ran", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    selectQuote("高亮");
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    fromParent({ [FLAG]: TOKEN, mode: null });
    vi.runAllTimers();
    expect(posted).toHaveLength(0);
    expect(marks()).toHaveLength(0);
  });

  it("ignores a selection that covers only whitespace", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    const blank = document.createTextNode("   ");
    document.body.appendChild(blank);
    const range = document.createRange();
    range.setStart(blank, 0);
    range.setEnd(blank, 3);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    expect(posted).toHaveLength(0);
  });

  it("only swallows the click that lands on a link", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    selectQuote("高亮");
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    const paragraph = document.querySelector("p") as HTMLElement;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    paragraph.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
  });

  it("draws nothing when the browser refuses the range", () => {
    const setStart = Range.prototype.setStart;
    Range.prototype.setStart = () => {
      throw new Error("refused");
    };
    try {
      fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
      expect(marks()).toHaveLength(0);
    } finally {
      Range.prototype.setStart = setStart;
    }
  });

  it("does not follow a link the selection happened to end on", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    selectQuote("高亮");
    const link = document.querySelector("a") as HTMLAnchorElement;
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5 }));
    vi.runAllTimers();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
  });

  it("a click on a control with no selection belongs to the page", () => {
    // Past any suppression window an earlier test left open on the shared runtime.
    vi.advanceTimersByTime(2000);
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    window.getSelection()?.removeAllRanges();
    const link = document.querySelector("a") as HTMLAnchorElement;
    link.dispatchEvent(new MouseEvent("mouseup", { clientX: 5, clientY: 5, bubbles: true }));
    vi.runAllTimers();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(posted).toHaveLength(0);
  });
});

describe("clicking an existing highlight", () => {
  it("removes it and reports the empty list", () => {
    stubRects((range) =>
      range.toString().includes("高亮") ? list(rect(10, 20, 60, 16)) : list(rect(0, 0, 8, 8)),
    );
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
    expect(marks()).toHaveLength(1);
    window.getSelection()?.removeAllRanges();
    // Inside the mark (10..70 x 20..36 in document coordinates).
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 20, clientY: 25 }));
    vi.runAllTimers();
    expect(marks()).toHaveLength(0);
    expect(lastPosted().highlights).toEqual([]);
  });

  it("leaves the list alone for a click on plain text", () => {
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
    window.getSelection()?.removeAllRanges();
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 400, clientY: 400 }));
    vi.runAllTimers();
    expect(marks()).toHaveLength(1);
    expect(posted).toHaveLength(0);
  });
});

describe("the page changing under the highlights", () => {
  it("repaints after the page mutates, and on resize", async () => {
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
    const p = document.querySelector("p") as HTMLElement;
    p.textContent = "这是一段可以被高亮的正文（更新）";
    // The observer delivers on a microtask; the repaint itself is debounced.
    await Promise.resolve();
    vi.advanceTimersByTime(300);
    expect(marks()).toHaveLength(1);
    window.dispatchEvent(new Event("resize"));
    expect(marks()).toHaveLength(1);
  });

  it("does not watch the page while nothing is highlighted", async () => {
    fromParent({ [FLAG]: TOKEN, highlights: [], mode: "highlight" });
    const p = document.querySelector("p") as HTMLElement;
    p.textContent = "改写";
    await Promise.resolve();
    vi.advanceTimersByTime(400);
    expect(marks()).toHaveLength(0);
  });

  it("coalesces several mutations into one repaint", async () => {
    fromParent({ [FLAG]: TOKEN, highlights: [anchor("a", "高亮")], mode: "highlight" });
    const p = document.querySelector("p") as HTMLElement;
    p.textContent = "这是一段可以被高亮的正文";
    await Promise.resolve();
    p.textContent = "这是一段可以被高亮的正文（二次）";
    await Promise.resolve();
    vi.advanceTimersByTime(300);
    expect(marks()).toHaveLength(1);
  });
});
