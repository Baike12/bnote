import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  anchorOfRange,
  collectText,
  offsetOfPoint,
  paintMarks,
  proseRoots,
  rangeOfAnchor,
} from "./highlightDom";
import type { AgentHighlight } from "./highlights";

/**
 * The DOM half of the agent highlights: the rendered text stream of a message
 * and the round trip between a selection and a stored anchor. Geometry is
 * stubbed (jsdom has no layout); the drawing itself is verified in the box
 * scenario.
 */

const BOX = { left: 4, top: 6, right: 404, bottom: 306, width: 400, height: 300 };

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

let hidden: (range: Range) => boolean = () => false;

/** jsdom's Range has no rects at all: stub the one method the stream and the marks read. */
function stubRects(impl: (range: Range) => DOMRectList): void {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    writable: true,
    value(this: Range) {
      return impl(this);
    },
  });
}

beforeEach(() => {
  document.body.replaceChildren();
  hidden = () => false;
  stubRects((range) => (hidden(range) ? list() : list(rect(0, 0, 8, 8))));
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mountMessage(html: string): HTMLElement {
  const md = document.createElement("div");
  md.className = "agent-md";
  md.dataset.hlEntry = "0";
  md.dataset.hlStep = "0";
  md.innerHTML = html;
  document.body.appendChild(md);
  return md;
}

describe("proseRoots", () => {
  it("selects the rendered markdown blocks only", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>正文</p></div>' +
        '<pre class="agent-code"><code>const a = 1;</code></pre>' +
        '<div class="agent-html-preview"><div class="agent-html-preview-bar">预览</div></div>' +
        '<div class="agent-md-text"><p>第二段</p></div>',
    );
    expect(proseRoots(md)).toHaveLength(2);
  });
});

describe("collectText", () => {
  it("concatenates the visible prose and skips everything that is not prose", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>第一段 <strong>加粗</strong> 文本</p></div>' +
        '<pre class="agent-code"><code>const a = 1;</code></pre>' +
        '<div class="agent-html-preview"><div class="agent-html-preview-bar">预览</div></div>' +
        '<div class="agent-mermaid"><span>图</span></div>' +
        '<div class="agent-hl-layer"><span>mark</span></div>' +
        '<div class="agent-md-text"><p>第二段</p></div>',
    );
    const stream = collectText(proseRoots(md));
    expect(stream.text).toBe("第一段 加粗 文本第二段");
    expect(stream.entries.map((e) => stream.text.slice(e.start, e.end)).join("")).toBe(stream.text);
  });

  it("leaves hidden text out of the stream so offsets never drift", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>可见</p><p style="display:none">HIDDEN</p><p>尾部</p></div>',
    );
    hidden = (range) => range.toString().includes("HIDDEN");
    const stream = collectText(proseRoots(md));
    expect(stream.text).toBe("可见尾部");
  });

  it("skips text inside elements the stream never reads", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>正文</p><script>var a = 1;</script></div>' +
        '<div class="agent-html-preview">预览</div>',
    );
    // Called with the whole message (not just its prose blocks): the skip list
    // still keeps the preview bar and scripts out.
    expect(collectText([md]).text).toBe("正文");
  });

  it("skips an empty text node", () => {
    const md = mountMessage('<div class="agent-md-text"><p>字</p></div>');
    md.querySelector("p")?.appendChild(document.createTextNode(""));
    expect(collectText(proseRoots(md)).text).toBe("字");
  });

  it("skips empty text nodes and roots without text", () => {
    const md = mountMessage('<div class="agent-md-text"><p> </p><p>字</p></div>');
    const roots = proseRoots(md);
    expect(collectText([...roots, document.createElement("div")]).text).toBe(" 字");
  });
});

describe("offsetOfPoint", () => {
  it("maps a text node point, an element point and an unknown node", () => {
    const md = mountMessage('<div class="agent-md-text"><p>甲乙</p><p>丙丁</p></div>');
    const roots = proseRoots(md);
    const stream = collectText(roots);
    const first = stream.entries[0]?.node;
    const second = stream.entries[1]?.node;
    expect(first && second).toBeTruthy();
    expect(offsetOfPoint(stream.entries, first as Text, 1)).toBe(1);
    // Past the end of a text node clamps to its end.
    expect(offsetOfPoint(stream.entries, first as Text, 99)).toBe(2);
    // A detached text node is outside the stream.
    expect(offsetOfPoint(stream.entries, document.createTextNode("x"), 0)).toBeNull();
    // An element container resolves through its children.
    const paragraph = md.querySelector("p") as Element;
    expect(offsetOfPoint(stream.entries, paragraph, 0)).toBe(0);
    // Offset 1 is past the only child: the end of that paragraph's text.
    expect(offsetOfPoint(stream.entries, paragraph, 1)).toBe(2);
    // The second paragraph's start is the offset after the first one.
    const secondP = md.querySelectorAll("p")[1] as Element;
    expect(offsetOfPoint(stream.entries, secondP, 0)).toBe(2);
    // A container holding no stream text has no offset.
    expect(offsetOfPoint(stream.entries, document.createElement("div"), 0)).toBeNull();
  });

  it("resolves a container point through the child at the offset", () => {
    const md = mountMessage('<div class="agent-md-text"><p>甲<strong>乙</strong>丙</p></div>');
    const roots = proseRoots(md);
    const stream = collectText(roots);
    const paragraph = md.querySelector("p") as Element;
    // offset 1 = the <strong> element (it contains "乙"); offset 2 = the text
    // node "丙" itself.
    expect(offsetOfPoint(stream.entries, paragraph, 1)).toBe(1);
    expect(offsetOfPoint(stream.entries, paragraph, 2)).toBe(2);
    // The element container resolves through its only child, and past its end.
    const strong = md.querySelector("strong") as Element;
    expect(offsetOfPoint(stream.entries, strong, 0)).toBe(1);
    expect(offsetOfPoint(stream.entries, strong, 1)).toBe(2);
    // A container holding several text nodes: the last one's end is the fallback.
    const block = md.querySelector(".agent-md-text") as Element;
    expect(offsetOfPoint(stream.entries, block, 5)).toBe(3);
    // A child at the offset that holds no stream text falls back the same way.
    const blank = document.createElement("p");
    blank.innerHTML = "甲<span></span>";
    md.querySelector(".agent-md-text")?.appendChild(blank);
    const blankStream = collectText(proseRoots(md));
    expect(offsetOfPoint(blankStream.entries, blank, 1)).toBe(4);
  });
});

describe("anchorOfRange", () => {
  function rangeOver(roots: Element[], quote: string): Range {
    const stream = collectText(roots);
    const start = stream.text.indexOf(quote);
    expect(start).toBeGreaterThanOrEqual(0);
    const from = stream.entries.find((e) => start >= e.start && start < e.end) as {
      node: Text;
      start: number;
    };
    const endOffset = start + quote.length;
    const to = stream.entries.find((e) => endOffset > e.start && endOffset <= e.end) as {
      node: Text;
      start: number;
    };
    const range = document.createRange();
    range.setStart(from.node, start - from.start);
    range.setEnd(to.node, endOffset - to.start);
    return range;
  }

  it("records the quote with its context and offset", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>前面的文字 带权最小二乘 的推导 后面的文字</p></div>',
    );
    const roots = proseRoots(md);
    const anchor = anchorOfRange(roots, rangeOver(roots, "带权最小二乘"));
    expect(anchor).toEqual({
      quote: "带权最小二乘",
      prefix: "前面的文字 ",
      suffix: " 的推导 后面的文字",
      offset: "前面的文字 ".length,
    });
  });

  it("trims a selection that overshoots into whitespace", () => {
    const md = mountMessage('<div class="agent-md-text"><p>甲 乙 丙</p></div>');
    const roots = proseRoots(md);
    const anchor = anchorOfRange(roots, rangeOver(roots, " 乙 "));
    expect(anchor?.quote).toBe("乙");
  });

  it("refuses a selection with no prose text in it", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>正文</p></div>' +
        '<pre class="agent-code"><code>const a = 1;</code></pre>',
    );
    const roots = proseRoots(md);
    const code = md.querySelector("code")?.firstChild as Text;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(code, 5);
    expect(anchorOfRange(roots, range)).toBeNull();
    // Whitespace-only selections produce no anchor either.
    const blank = document.createRange();
    const text = md.querySelector("p")?.firstChild as Text;
    const space = document.createTextNode("   ");
    (text.parentElement as Element).appendChild(space);
    blank.setStart(space, 0);
    blank.setEnd(space, 3);
    expect(anchorOfRange(proseRoots(md), blank)).toBeNull();
  });

  it("refuses a selection that starts outside the prose", () => {
    const md = mountMessage(
      '<div class="agent-md-text"><p>正文</p></div>' +
        '<pre class="agent-code"><code>const a = 1;</code></pre>',
    );
    const code = md.querySelector("code")?.firstChild as Text;
    const prose = md.querySelector("p")?.firstChild as Text;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(prose, 2);
    expect(anchorOfRange(proseRoots(md), range)).toBeNull();
  });

  it("caps a very long selection", () => {
    const long = "字".repeat(2500);
    const md = mountMessage(`<div class="agent-md-text"><p>${long}</p></div>`);
    const roots = proseRoots(md);
    const range = document.createRange();
    const node = md.querySelector("p")?.firstChild as Text;
    range.setStart(node, 0);
    range.setEnd(node, 2500);
    expect(anchorOfRange(roots, range)?.quote).toHaveLength(2000);
  });
});

describe("rangeOfAnchor", () => {
  it("relocates a stored anchor in the current text", () => {
    const md = mountMessage('<div class="agent-md-text"><p>开头 带权最小二乘 结尾</p></div>');
    const stream = collectText(proseRoots(md));
    const range = rangeOfAnchor(stream, {
      quote: "带权最小二乘",
      prefix: "开头 ",
      suffix: " 结尾",
      offset: 3,
    });
    expect(range?.toString()).toBe("带权最小二乘");
  });

  it("returns null when the text no longer matches", () => {
    const md = mountMessage('<div class="agent-md-text"><p>改写过的文字</p></div>');
    const stream = collectText(proseRoots(md));
    expect(
      rangeOfAnchor(stream, { quote: "带权最小二乘", prefix: "", suffix: "", offset: 0 }),
    ).toBeNull();
    expect(
      rangeOfAnchor({ text: "", entries: [] }, { quote: "x", prefix: "", suffix: "", offset: 0 }),
    ).toBeNull();
  });

  it("returns null when the stream has no node for the quote", () => {
    const md = mountMessage('<div class="agent-md-text"><p>ab</p></div>');
    const node = md.querySelector("p")?.firstChild as Text;
    // No entry at all: the start point cannot be resolved.
    expect(
      rangeOfAnchor(
        { text: "ab", entries: [] },
        { quote: "ab", prefix: "", suffix: "", offset: 0 },
      ),
    ).toBeNull();
    // Only the first character is mapped: the end point cannot be resolved.
    expect(
      rangeOfAnchor(
        { text: "ab", entries: [{ node, start: 0, end: 1 }] },
        { quote: "ab", prefix: "", suffix: "", offset: 0 },
      ),
    ).toBeNull();
  });

  it("returns null when the browser refuses the range", () => {
    const md = mountMessage('<div class="agent-md-text"><p>正文</p></div>');
    const stream = collectText(proseRoots(md));
    const setStart = Range.prototype.setStart;
    Range.prototype.setStart = () => {
      throw new Error("refused");
    };
    try {
      expect(
        rangeOfAnchor(stream, { quote: "正文", prefix: "", suffix: "", offset: 0 }),
      ).toBeNull();
    } finally {
      Range.prototype.setStart = setStart;
    }
  });
});

describe("paintMarks", () => {
  function highlight(quote: string, id = "hl-1"): AgentHighlight {
    return {
      id,
      target: { kind: "md", entry: 0, step: 0 },
      quote,
      prefix: "",
      suffix: "",
      offset: 0,
      createdAt: 1,
    };
  }

  function container(html: string): { md: HTMLElement; layer: HTMLElement } {
    const md = mountMessage(`<div class="agent-md-text"><p>${html}</p></div>`);
    const layer = document.createElement("div");
    layer.className = "agent-hl-layer";
    md.appendChild(layer);
    md.getBoundingClientRect = () => BOX as DOMRect;
    return { md, layer };
  }

  it("draws one mark per line box, in the message's own coordinates", () => {
    const { md, layer } = container("带权最小二乘的推导");
    stubRects((range) =>
      range.toString() !== "带权最小二乘"
        ? list(rect(0, 0, 8, 8))
        : list(rect(24, 30, 80, 16), rect(110, 30, 20, 16)),
    );
    paintMarks(md, layer, [highlight("带权最小二乘")]);
    const marks = Array.from(layer.querySelectorAll<HTMLElement>(".agent-hl-mark"));
    // Two rects on the same line merge into one mark; the position is relative
    // to the message box, so scrolling the transcript moves them with the text.
    expect(marks).toHaveLength(1);
    expect(marks[0]?.dataset.hlId).toBe("hl-1");
    expect(marks[0]?.style.left).toBe(`${24 - BOX.left}px`);
    expect(marks[0]?.style.top).toBe(`${30 - BOX.top}px`);
    expect(marks[0]?.style.width).toBe(`${130 - 24}px`);
    expect(marks[0]?.style.height).toBe("16px");
  });

  it("clears the layer for an empty list and skips anchors that no longer match", () => {
    const { md, layer } = container("正文");
    paintMarks(md, layer, [highlight("正文")]);
    expect(layer.childElementCount).toBe(1);
    paintMarks(md, layer, [highlight("不存在的引用")]);
    expect(layer.childElementCount).toBe(0);
    paintMarks(md, layer, [highlight("正文")]);
    paintMarks(md, layer, []);
    expect(layer.childElementCount).toBe(0);
  });

  it("does nothing without a container, a layer or prose", () => {
    paintMarks(null, document.createElement("div"), [highlight("x")]);
    const md = mountMessage('<pre class="agent-code"><code>x</code></pre>');
    const layer = document.createElement("div");
    paintMarks(md, layer, [highlight("x")]);
    expect(layer.childElementCount).toBe(0);
    const empty = container("正文");
    paintMarks(empty.md, null, [highlight("正文")]);
  });

  it("skips a range whose rects are all empty", () => {
    const { md, layer } = container("正文");
    stubRects((range) =>
      range.toString() === "正文" ? list(rect(10, 10, 0, 0)) : list(rect(0, 0, 8, 8)),
    );
    paintMarks(md, layer, [highlight("正文")]);
    expect(layer.childElementCount).toBe(0);
  });
});
