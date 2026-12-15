import { afterEach, describe, expect, it, vi } from "vitest";
import { collectCursorFacts } from "@/lib/pointerShape";

/**
 * Facts at a point.
 *
 * The resolver turns these into a shape, so the facts must mirror what the
 * browser's own `cursor: auto` looks at: the element's computed cursor (or its
 * pseudo-element's), links, editable fields, selectable text and scrollbars.
 * jsdom has no layout, so the geometry each case needs is provided here.
 */

function pointAt(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
  });
}

function style(cursor: string, userSelect?: string): CSSStyleDeclaration {
  return {
    cursor,
    userSelect: userSelect ?? "",
    getPropertyValue: (name: string) => (name === "user-select" ? (userSelect ?? "") : ""),
  } as unknown as CSSStyleDeclaration;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("collectCursorFacts", () => {
  it("is null when nothing is under the point", () => {
    pointAt(null);
    expect(collectCursorFacts(window, 1, 1)).toBeNull();
  });

  it("returns the element's own computed cursor", () => {
    const row = document.createElement("div");
    document.body.appendChild(row);
    pointAt(row);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("pointer"));
    const facts = collectCursorFacts(window, 10, 10);
    expect(facts?.cursor).toBe("pointer");
    expect(facts?.base).toBe(window.location.href);
  });

  it("falls back to auto when the element has no cursor value", () => {
    const row = document.createElement("div");
    document.body.appendChild(row);
    pointAt(row);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style(""));
    expect(collectCursorFacts(window, 10, 10)?.cursor).toBe("auto");
  });

  it("reads a pseudo-element's cursor when the element itself is auto", () => {
    const resizer = document.createElement("div");
    document.body.appendChild(resizer);
    pointAt(resizer);
    vi.spyOn(window, "getComputedStyle").mockImplementation((_target, pseudo) => {
      if (pseudo === "::after")
        return { content: '""', cursor: "col-resize" } as CSSStyleDeclaration;
      if (pseudo === "::before") return { content: "none", cursor: "auto" } as CSSStyleDeclaration;
      return style("auto");
    });
    expect(collectCursorFacts(window, 10, 10)?.cursor).toBe("col-resize");
  });

  it("marks a link and an editable field, and never both", () => {
    const anchor = document.createElement("a");
    anchor.setAttribute("href", "#x");
    const span = document.createElement("span");
    anchor.appendChild(span);
    document.body.appendChild(anchor);
    pointAt(span);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    const link = collectCursorFacts(window, 5, 5);
    expect(link?.link).toBe(true);
    expect(link?.editable).toBe(false);

    const field = document.createElement("input");
    document.body.appendChild(field);
    pointAt(field);
    const fieldFacts = collectCursorFacts(window, 5, 5);
    expect(fieldFacts?.editable).toBe(true);
    expect(fieldFacts?.link).toBe(false);

    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.appendChild(editable);
    pointAt(editable);
    expect(collectCursorFacts(window, 5, 5)?.editable).toBe(true);
  });

  it("treats an SVG element as neither editable nor scrollable", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    document.body.appendChild(svg);
    pointAt(svg);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    const facts = collectCursorFacts(window, 5, 5);
    expect(facts?.editable).toBe(false);
    expect(facts?.scrollbar).toBe(false);
    expect(facts?.link).toBe(false);
  });

  it("detects the scrollbar strip of the hit element", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "offsetWidth", { value: 120, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: 105, configurable: true });
    Object.defineProperty(scroller, "offsetHeight", { value: 200, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 200, configurable: true });
    scroller.getBoundingClientRect = () =>
      ({ right: 100, bottom: 50, left: 0, top: 0, width: 100, height: 50 }) as DOMRect;
    pointAt(scroller);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));

    // 15px of scrollbar at the right edge.
    expect(collectCursorFacts(window, 90, 20)?.scrollbar).toBe(true);
    expect(collectCursorFacts(window, 40, 20)?.scrollbar).toBe(false);
    expect(collectCursorFacts(window, 110, 20)?.scrollbar).toBe(false);
  });

  it("detects the horizontal scrollbar strip as well", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "offsetWidth", { value: 200, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: 200, configurable: true });
    Object.defineProperty(scroller, "offsetHeight", { value: 120, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 105, configurable: true });
    scroller.getBoundingClientRect = () =>
      ({ right: 100, bottom: 50, left: 0, top: 0, width: 100, height: 50 }) as DOMRect;
    pointAt(scroller);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    expect(collectCursorFacts(window, 20, 42)?.scrollbar).toBe(true);
    expect(collectCursorFacts(window, 20, 10)?.scrollbar).toBe(false);
  });

  it("counts selectable text as text only when the point is inside its box", () => {
    const paragraph = document.createElement("p");
    const text = document.createTextNode("hello world");
    paragraph.appendChild(text);
    document.body.appendChild(paragraph);
    pointAt(paragraph);
    object(document, "caretRangeFromPoint", () => ({
      startContainer: text,
      startOffset: 0,
    }));
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    stubRangeRects([{ left: 0, right: 80, top: 0, bottom: 16 }]);

    expect(collectCursorFacts(window, 10, 8)?.text).toBe(true);
    // Outside the line box the caret still snaps to the text, but the pointer
    // is not over it.
    expect(collectCursorFacts(window, 10, 40)?.text).toBe(false);
  });

  it("ignores text under user-select: none", () => {
    const paragraph = document.createElement("p");
    const text = document.createTextNode("hello");
    paragraph.appendChild(text);
    document.body.appendChild(paragraph);
    pointAt(paragraph);
    object(document, "caretRangeFromPoint", () => ({ startContainer: text, startOffset: 0 }));
    vi.spyOn(window, "getComputedStyle").mockImplementation((target, pseudo) => {
      if (pseudo) return style("auto");
      if (target === paragraph) return style("auto", "none");
      return style("auto");
    });
    stubRangeRects([{ left: 0, right: 80, top: 0, bottom: 16 }]);
    expect(collectCursorFacts(window, 10, 8)?.text).toBe(false);
  });

  it("is not text over an editable field or a scrollbar", () => {
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    pointAt(field);
    object(document, "caretRangeFromPoint", () => null);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    const facts = collectCursorFacts(window, 10, 8);
    expect(facts?.editable).toBe(true);
    expect(facts?.text).toBe(false);
  });

  it("is not text where the caret API is missing", () => {
    const paragraph = document.createElement("p");
    paragraph.appendChild(document.createTextNode("hello"));
    document.body.appendChild(paragraph);
    pointAt(paragraph);
    object(document, "caretRangeFromPoint", undefined);
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    expect(collectCursorFacts(window, 10, 8)?.text).toBe(false);
  });

  it("is not text when the caret lands outside a text node", () => {
    const paragraph = document.createElement("p");
    document.body.appendChild(paragraph);
    pointAt(paragraph);
    object(document, "caretRangeFromPoint", () => ({
      startContainer: paragraph,
      startOffset: 0,
    }));
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style("auto"));
    expect(collectCursorFacts(window, 10, 8)?.text).toBe(false);
  });
});

/** Replaces one own property on `target`, including one the prototype defines. */
function object(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
}

/** jsdom has no layout: a range reports no boxes unless the test says so. */
function stubRangeRects(
  rects: { left: number; right: number; top: number; bottom: number }[],
): void {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => rects,
    configurable: true,
    writable: true,
  });
}
