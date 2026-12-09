import { beforeEach, describe, expect, it } from "vitest";
import {
  caretAtPoint,
  clampPx,
  lineBandsAtY,
  pageMetrics,
  selectionBoundary,
  selectionRects,
  snapFlipToLine,
  spanRects,
  textLines,
} from "./geometry";

/**
 * PDF geometry is one batched layout read followed by pure arithmetic. The
 * boundaries that matter: page offsets use the scroll content's coordinate
 * space, tiny/empty span rectangles are not lines, and a boundary in a page
 * gap or margin produces no line (the landing spot is then left as is).
 *
 * The selection tests below lock the 2026-12-09 over-selection: a drag that
 * ended on blank paper anchored the browser range on the page container, and
 * since a range bounded by an element covers every text run after it in DOM
 * order, a two-line drag became a page-wide highlight.
 */

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function rect({ left, top, right, bottom }: Box) {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function setRect(el: Element, box: Box): void {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => rect(box),
  });
}

function span(boxes: Box[]): HTMLSpanElement {
  const el = document.createElement("span");
  Object.defineProperty(el, "getClientRects", {
    configurable: true,
    value: () => boxes.map(rect),
  });
  return el;
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe("clampPx", () => {
  it("clamps into [0, size]", () => {
    expect(clampPx(-5, 100)).toBe(0);
    expect(clampPx(40, 100)).toBe(40);
    expect(clampPx(140, 100)).toBe(100);
  });
});

describe("pageMetrics", () => {
  it("converts viewport rectangles to scroll-content coordinates", () => {
    const scroll = document.createElement("div");
    scroll.scrollTop = 500;
    setRect(scroll, { left: 0, top: 100, right: 600, bottom: 900 });

    const first = document.createElement("div");
    setRect(first, { left: 0, top: 150, right: 600, bottom: 950 });
    const third = document.createElement("div");
    setRect(third, { left: 0, top: 1000, right: 600, bottom: 1800 });

    const metrics = pageMetrics(
      scroll,
      new Map([
        [1, first],
        [3, third],
      ]),
    );
    expect(metrics).toEqual([
      { page: 1, top: 550, height: 800 },
      { page: 3, top: 1400, height: 800 },
    ]);
  });
});

describe("spanRects", () => {
  it("keeps real line rectangles and drops empty ones", () => {
    const textLayer = document.createElement("div");
    textLayer.append(
      span([
        { left: 10, top: 20, right: 110, bottom: 40 },
        { left: 10, top: 40, right: 10.4, bottom: 41 }, // hairline: not a line
      ]),
      span([{ left: 10, top: 60, right: 90, bottom: 60.4 }]), // zero height
    );

    expect(spanRects(textLayer)).toEqual([{ left: 10, top: 20, right: 110, bottom: 40 }]);
  });

  it("returns every client rectangle of a span (a wrapped line has several)", () => {
    const textLayer = document.createElement("div");
    textLayer.append(
      span([
        { left: 10, top: 20, right: 200, bottom: 40 },
        { left: 10, top: 40, right: 120, bottom: 60 },
      ]),
    );
    expect(spanRects(textLayer)).toHaveLength(2);
  });
});

function pdfPage(box: Box, texts: HTMLSpanElement[] | null): HTMLDivElement {
  const page = document.createElement("div");
  page.className = "pdf-page";
  setRect(page, box);
  if (texts) {
    const layer = document.createElement("div");
    layer.className = "textLayer";
    layer.append(...texts);
    page.append(layer);
  }
  return page;
}

describe("lineBandsAtY", () => {
  it("returns only the text lines crossing the boundary inside a page", () => {
    const scroll = document.createElement("div");
    const crossing = span([{ left: 10, top: 195, right: 400, bottom: 205 }]);
    const above = span([{ left: 10, top: 150, right: 400, bottom: 180 }]);
    const marginOnly = span([{ left: 600, top: 195, right: 700, bottom: 205 }]);
    scroll.append(
      pdfPage({ left: 0, top: 100, right: 500, bottom: 900 }, [crossing, above, marginOnly]),
    );
    document.body.append(scroll);

    expect(lineBandsAtY(scroll, 200)).toEqual([{ top: 195, bottom: 205 }]);
  });

  it("returns no line for a page gap or a page without a text layer", () => {
    const scroll = document.createElement("div");
    scroll.append(
      pdfPage({ left: 0, top: 100, right: 500, bottom: 300 }, [span([])]),
      pdfPage({ left: 0, top: 400, right: 500, bottom: 900 }, null),
    );
    document.body.append(scroll);

    expect(lineBandsAtY(scroll, 350)).toEqual([]);
    expect(lineBandsAtY(scroll, 500)).toEqual([]);
  });
});

describe("snapFlipToLine", () => {
  it("aligns the crossing line's near edge with the read boundary", () => {
    const scroll = document.createElement("div");
    const page = pdfPage({ left: 0, top: 0, right: 500, bottom: 1000 }, [
      span([{ left: 10, top: 195, right: 400, bottom: 205 }]),
    ]);
    scroll.append(page);
    document.body.append(scroll);
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });

    // step 0.5 -> boundary at 100 + 200 * 50% = 200; the top edge is 5px off,
    // inside the 8px tolerance (2% of the 400px viewport).
    expect(snapFlipToLine(scroll, 500, 0.5)).toBe(495);
  });

  it("keeps the position when the boundary falls into a margin", () => {
    const scroll = document.createElement("div");
    scroll.append(pdfPage({ left: 0, top: 0, right: 500, bottom: 1000 }, [span([])]));
    document.body.append(scroll);
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });

    expect(snapFlipToLine(scroll, 500, 0.5)).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Selection -> highlight
// ---------------------------------------------------------------------------

/** A text span whose single run is laid out at `box`. */
function textSpan(text: string, box: Box): HTMLSpanElement {
  const el = span([box]);
  el.append(document.createTextNode(text));
  return el;
}

/** A page-sized box for the tests below. */
const PAGE = { left: 0, top: 0, right: 600, bottom: 800 };

/** The caret APIs a browser may expose; jsdom implements neither. */
interface CaretApis {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
}

function caretApis(): CaretApis {
  return document as unknown as CaretApis;
}

function dropCaretApis(...names: Array<keyof CaretApis>): void {
  const target = document as unknown as Record<string, unknown>;
  for (const name of names) delete target[name];
}

function textLayer(...spans: HTMLSpanElement[]): HTMLDivElement {
  const textDiv = document.createElement("div");
  textDiv.className = "textLayer";
  textDiv.append(...spans);
  document.body.append(textDiv);
  return textDiv;
}

/** The line spans of the standard two-line layer. */
function twoLines(): { textDiv: HTMLDivElement; first: HTMLSpanElement; second: HTMLSpanElement } {
  const first = textSpan("第一行", { left: 100, top: 100, right: 300, bottom: 120 });
  const second = textSpan("第二行", { left: 100, top: 140, right: 300, bottom: 160 });
  return { textDiv: textLayer(first, second), first, second };
}

interface RangeRecord {
  started: Node | null;
  ended: Node | null;
}

/**
 * A stand-in for the browser range. Its client rects emulate the failure:
 * a boundary on a text node contributes that run's rect, while a boundary on
 * an element contributes the whole container box.
 */
function stubRange(collapsed = false): RangeRecord {
  const record: RangeRecord = { started: null, ended: null };
  document.createRange = () =>
    ({
      setStart(node: Node) {
        record.started = node;
      },
      setEnd(node: Node) {
        record.ended = node;
      },
      collapsed,
      getClientRects() {
        const boxes: Box[] = [];
        for (const node of [record.started, record.ended]) {
          if (node?.nodeType === Node.TEXT_NODE) {
            const parent = node.parentElement;
            for (const r of parent?.getClientRects() ?? []) {
              boxes.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
            }
          } else if (node) {
            boxes.push(PAGE);
          }
        }
        return boxes.map(rect) as unknown as DOMRectList;
      },
    }) as unknown as Range;
  return record;
}

/** A selection whose focus sits on the text layer element, like a drag that ended on blank paper. */
function selectionToContainerEdge(first: HTMLSpanElement, textDiv: HTMLDivElement): Selection {
  return {
    isCollapsed: false,
    rangeCount: 1,
    anchorNode: first.firstChild,
    anchorOffset: 0,
    focusNode: textDiv,
    focusOffset: textDiv.childNodes.length,
  } as unknown as Selection;
}

describe("caretAtPoint", () => {
  it("maps a point outside the glyphs to the nearest line and its near edge", () => {
    const { textDiv, first, second } = twoLines();
    // Right margin of the second line: the run's end.
    expect(caretAtPoint(textDiv, { x: 500, y: 150 })).toEqual({
      node: second.firstChild,
      offset: 3,
    });
    // Left margin of the first line: its start.
    expect(caretAtPoint(textDiv, { x: 10, y: 110 })).toEqual({
      node: first.firstChild,
      offset: 0,
    });
  });

  it("prefers the browser caret at the clamped point", () => {
    const { textDiv, second } = twoLines();
    const apis = caretApis();
    apis.caretRangeFromPoint = () =>
      ({ startContainer: second.firstChild, startOffset: 1 }) as unknown as Range;
    try {
      expect(caretAtPoint(textDiv, { x: 500, y: 150 })).toEqual({
        node: second.firstChild,
        offset: 1,
      });
    } finally {
      dropCaretApis("caretRangeFromPoint");
    }
  });

  it("falls back to caretPositionFromPoint when the WebKit API is missing", () => {
    const { textDiv, second } = twoLines();
    const apis = caretApis();
    apis.caretPositionFromPoint = () => ({ offsetNode: second.firstChild as Text, offset: 2 });
    try {
      expect(caretAtPoint(textDiv, { x: 500, y: 150 })).toEqual({
        node: second.firstChild,
        offset: 2,
      });
    } finally {
      dropCaretApis("caretPositionFromPoint");
    }
  });

  it("ignores a caret that is not inside a text layer", () => {
    const { textDiv, second } = twoLines();
    const apis = caretApis();
    apis.caretRangeFromPoint = () => ({ startContainer: document.body }) as unknown as Range;
    apis.caretPositionFromPoint = () => ({ offsetNode: document.body, offset: 0 });
    try {
      // Both APIs refuse: the run's near edge is the fallback.
      expect(caretAtPoint(textDiv, { x: 500, y: 150 })).toEqual({
        node: second.firstChild,
        offset: 3,
      });
    } finally {
      dropCaretApis("caretRangeFromPoint", "caretPositionFromPoint");
    }
  });

  it("returns null for an empty layer and for a run without text", () => {
    const empty = document.createElement("div");
    empty.className = "textLayer";
    document.body.append(empty);
    expect(caretAtPoint(empty, { x: 10, y: 10 })).toBeNull();

    const bare = textLayer(span([{ left: 100, top: 100, right: 300, bottom: 120 }]));
    expect(caretAtPoint(bare, { x: 200, y: 110 })).toBeNull();
  });
});

describe("selectionBoundary", () => {
  it("keeps a text boundary and clamps its offset", () => {
    const { textDiv, first } = twoLines();
    expect(selectionBoundary(first.firstChild, 99, textDiv, null)).toEqual({
      node: first.firstChild,
      offset: 3,
    });
    expect(selectionBoundary(first.firstChild, -4, textDiv, null)).toEqual({
      node: first.firstChild,
      offset: 0,
    });
  });

  it("resolves an element boundary from the pointer, and refuses it without one", () => {
    const { textDiv, second } = twoLines();
    expect(selectionBoundary(textDiv, 2, textDiv, null)).toBeNull();
    expect(selectionBoundary(textDiv, 2, textDiv, { x: 500, y: 150 })).toEqual({
      node: second.firstChild,
      offset: 3,
    });
    expect(selectionBoundary(null, 0, textDiv, null)).toBeNull();
  });
});

describe("selectionRects", () => {
  it("stops at the nearest line when the drag ended on blank paper", () => {
    const { textDiv, first, second } = twoLines();
    const record = stubRange();
    const original = document.createRange;
    try {
      const rects = selectionRects(
        selectionToContainerEdge(first, textDiv),
        textDiv,
        PAGE,
        { x: 110, y: 110 },
        { x: 500, y: 150 },
      );
      // The container boundary was turned into the second line's text, so the
      // range never covers the text-layer box (which would normalize to h=1).
      expect(record.started).toBe(first.firstChild);
      expect(record.ended).toBe(second.firstChild);
      expect(rects).toHaveLength(2);
      expect(rects.every((r) => r.h < 0.1)).toBe(true);
    } finally {
      document.createRange = original;
    }
  });

  it("refuses an element boundary without a pointer", () => {
    const { textDiv, first } = twoLines();
    const original = document.createRange;
    try {
      stubRange();
      const rects = selectionRects(
        selectionToContainerEdge(first, textDiv),
        textDiv,
        PAGE,
        null,
        null,
      );
      expect(rects).toEqual([]);
    } finally {
      document.createRange = original;
    }
  });

  it("reads a selection inside the text from its own boundaries", () => {
    const { textDiv, first, second } = twoLines();
    const record = stubRange();
    const original = document.createRange;
    try {
      const selection = {
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: first.firstChild,
        anchorOffset: 1,
        focusNode: second.firstChild,
        focusOffset: 2,
      } as unknown as Selection;
      expect(selectionRects(selection, textDiv, PAGE, null, null)).toHaveLength(2);
      expect(record.started).toBe(first.firstChild);
      expect(record.ended).toBe(second.firstChild);
    } finally {
      document.createRange = original;
    }
  });

  it("orders a reversed selection by document position", () => {
    const { textDiv, first, second } = twoLines();
    const record = stubRange();
    const original = document.createRange;
    try {
      const selection = {
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: second.firstChild,
        anchorOffset: 2,
        focusNode: first.firstChild,
        focusOffset: 1,
      } as unknown as Selection;
      expect(selectionRects(selection, textDiv, PAGE, null, null)).toHaveLength(2);
      expect(record.started).toBe(first.firstChild);
      expect(record.ended).toBe(second.firstChild);
    } finally {
      document.createRange = original;
    }
  });

  it("returns nothing for a collapsed selection or a collapsed range", () => {
    const { textDiv, first } = twoLines();
    const original = document.createRange;
    try {
      expect(
        selectionRects(
          { isCollapsed: true, rangeCount: 0 } as unknown as Selection,
          textDiv,
          PAGE,
          null,
          null,
        ),
      ).toEqual([]);
      stubRange(true);
      const selection = {
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: first.firstChild,
        anchorOffset: 0,
        focusNode: first.firstChild,
        focusOffset: 1,
      } as unknown as Selection;
      expect(selectionRects(selection, textDiv, PAGE, null, null)).toEqual([]);
    } finally {
      document.createRange = original;
    }
  });
});

describe("textLines", () => {
  it("keeps the span beside each run", () => {
    const { textDiv, first, second } = twoLines();
    expect(textLines(textDiv)).toEqual([
      { span: first, left: 100, top: 100, right: 300, bottom: 120 },
      { span: second, left: 100, top: 140, right: 300, bottom: 160 },
    ]);
  });
});
