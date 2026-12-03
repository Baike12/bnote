import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webAnnotationRuntime } from "./webAnnotationRuntime";
import { locateQuote, normalizeWebAnnotations, textPointAt } from "./webAnnotations";
import { mergeLineRects } from "./pdfAnnotations";
import { normalizePageStep, snapScrollTopToLine } from "./reading";
import { eventKeyName, parseBinding } from "@/commands/keys";
import type { WebAnnotation } from "./webAnnotations";

/**
 * The lifecycle half of the injected web runtime: the per-URL reading position,
 * SPA route changes, the note card, translation-card dismissal, the inner
 * scroll container, page-turn line snapping, click suppression and the
 * no-shadow-DOM fallback.
 *
 * Like the interaction test, the runtime's window listeners are recorded and
 * removed after every test, so one instance cannot answer another test's
 * events. jsdom has no layout, so `Range.getClientRects` and
 * `caretRangeFromPoint` are the only seams stubbed — with the geometry a real
 * browser reports.
 */

interface AnnoApi {
  setMode: (value: unknown) => void;
  setTranslate: (value: unknown) => void;
  showTranslation: (...args: unknown[]) => void;
  merge: (payload: unknown) => void;
  export: () => { url: string; annotations: WebAnnotation[] };
  refresh: () => void;
  page: (delta: number) => boolean;
  setStep: (value: unknown) => void;
  setKeys: (prev: unknown, next: unknown) => void;
  setHostKeys: (value: unknown) => void;
}

interface ListenerRecord {
  type: string;
  handler: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  x: number;
  y: number;
  toJSON: () => void;
}

const START_PATH = "/article";
const HOST_ID = "bnote-web-anno-host";
const SHADE_HOST_ID = "bnote-read-shade-host";
const TRANSLATE_HOST_ID = "bnote-web-translate-host";
const ANNOTATION_STORE = "bnote:web-annotations:v1:";
const POSITION_STORE = "bnote:web-position:v1:";

const listeners: ListenerRecord[] = [];
const nativeAddEventListener = window.addEventListener;
const nativePushState = history.pushState;
const nativeReplaceState = history.replaceState;
const originalGetClientRects = Range.prototype.getClientRects;
const documentWithCaret = document as Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};
const nativeCaretRangeFromPoint = documentWithCaret.caretRangeFromPoint;

const HELPERS = {
  locateQuote,
  textPointAt,
  mergeLineRects,
  normalizeWebAnnotations,
  normalizePageStep,
  snapScrollTopToLine,
  parseBinding,
  eventKeyName,
  cursorHighlight: "data:image/png;base64,AA==",
  cursorNote: "data:image/png;base64,AA==",
};

function start(): AnnoApi {
  delete (window as unknown as { __bnoteAnno?: AnnoApi }).__bnoteAnno;
  delete (window as unknown as { __bnoteReader?: unknown }).__bnoteReader;
  webAnnotationRuntime(HELPERS);
  const api = (window as unknown as { __bnoteAnno?: AnnoApi }).__bnoteAnno;
  if (!api) throw new Error("runtime did not expose __bnoteAnno");
  return api;
}

function disposeListeners(): void {
  for (const record of listeners) {
    window.removeEventListener(record.type, record.handler, record.options);
  }
  listeners.length = 0;
  window.addEventListener = nativeAddEventListener;
}

function rectList(rects: RectLike[]): DOMRectList {
  return Object.assign(rects, {
    item: (index: number) => rects[index] ?? null,
  }) as unknown as DOMRectList;
}

function fakeRect(left: number, top: number, width: number, height: number): RectLike {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => {},
  };
}

/** One 16px line box per 40 characters, starting at the origin (a real browser's report for a text range). */
function stubRangeGeometry(): void {
  Range.prototype.getClientRects = function stubbed(this: Range): DOMRectList {
    const text = this.toString();
    const rects: RectLike[] = [];
    const perLine = 40;
    for (let start = 0; start < Math.max(1, text.length); start += perLine) {
      const width = Math.min(perLine, text.length - start) * 7 || 1;
      rects.push(fakeRect(0, 0, width, 16));
    }
    return rectList(rects);
  };
}

/** Make the document scrollable: jsdom reports 0 for both heights by default. */
function makeScrollable(scrollHeight = 3000, clientHeight = 800): void {
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: scrollHeight,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: clientHeight,
  });
}

function appendParagraph(content: string): Text {
  const paragraph = document.createElement("p");
  const text = document.createTextNode(content);
  paragraph.appendChild(text);
  document.body.appendChild(paragraph);
  return text;
}

function annotation(
  id: string,
  quote: string,
  offset = 0,
  kind: "highlight" | "note" = "highlight",
): WebAnnotation {
  return {
    id,
    quote,
    prefix: "",
    suffix: "",
    offset,
    kind,
    text: "",
    createdAt: 1,
  };
}

function titlePayload(prefix: string): { annotations: WebAnnotation[] } {
  expect(document.title.startsWith(prefix)).toBe(true);
  return JSON.parse(document.title.slice(prefix.length)) as { annotations: WebAnnotation[] };
}

function selectText(node: Text, start: number, end: number): void {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection();
  if (!selection) throw new Error("no selection");
  selection.removeAllRanges();
  selection.addRange(range);
}

function selectAndCreate(): void {
  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 2, clientY: 2 }));
  vi.runAllTimers();
}

function shadowOf(id: string): ShadowRoot {
  const host = document.getElementById(id);
  if (!host?.shadowRoot) throw new Error(`no shadow root on #${id}`);
  return host.shadowRoot;
}

beforeEach(() => {
  window.addEventListener = function recording(
    this: Window,
    type: string,
    handler: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    listeners.push({ type, handler, options });
    nativeAddEventListener.call(this, type, handler, options);
  } as typeof window.addEventListener;

  history.pushState = nativePushState;
  history.replaceState = nativeReplaceState;
  nativeReplaceState.call(history, {}, "", START_PATH);

  delete (window as unknown as { __bnoteAnno?: AnnoApi }).__bnoteAnno;
  delete (window as unknown as { __bnoteReader?: unknown }).__bnoteReader;
  for (const id of [HOST_ID, SHADE_HOST_ID, TRANSLATE_HOST_ID]) {
    document.querySelectorAll(`#${id}`).forEach((el) => el.remove());
  }
  document.body.replaceChildren();
  document.title = "";
  localStorage.clear();
  stubRangeGeometry();
  makeScrollable();
  document.documentElement.scrollTop = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Range.prototype.getClientRects = originalGetClientRects;
  documentWithCaret.caretRangeFromPoint = nativeCaretRangeFromPoint;
  history.pushState = nativePushState;
  history.replaceState = nativeReplaceState;
  disposeListeners();
});

describe("the per-URL reading position", () => {
  it("restores the saved ratio once layout settles, across the page's growth attempts", () => {
    localStorage.setItem(POSITION_STORE + location.href, JSON.stringify({ r: 0.5, at: 1 }));

    start();
    vi.runAllTimers();

    // content 3000, viewport 800 -> max 2200; 50% is 1100.
    expect(document.documentElement.scrollTop).toBe(1100);
  });

  it("a user gesture gives up the landing spot before the timed restores run", () => {
    localStorage.setItem(POSITION_STORE + location.href, JSON.stringify({ r: 0.5, at: 1 }));

    start();
    window.dispatchEvent(new Event("wheel"));
    vi.runAllTimers();

    expect(document.documentElement.scrollTop).toBe(0);
  });

  it("the ratio is stored only after scrolling stops", () => {
    start();
    document.documentElement.scrollTop = 550;

    window.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(349);
    expect(localStorage.getItem(POSITION_STORE + location.href)).toBeNull();

    vi.advanceTimersByTime(1);
    const saved = JSON.parse(localStorage.getItem(POSITION_STORE + location.href) as string) as {
      r: number;
      at: number;
    };
    expect(saved.r).toBeCloseTo(0.25, 6);
    expect(typeof saved.at).toBe("number");
  });

  it("leaving the page flushes a position still inside the debounce window", () => {
    start();
    document.documentElement.scrollTop = 1100;
    window.dispatchEvent(new Event("scroll"));

    window.dispatchEvent(new Event("pagehide"));

    const saved = JSON.parse(localStorage.getItem(POSITION_STORE + location.href) as string) as {
      r: number;
    };
    expect(saved.r).toBeCloseTo(0.5, 6);
  });

  it("a corrupt or malformed position is ignored instead of breaking the page", () => {
    localStorage.setItem(POSITION_STORE + location.href, "{not json");
    start();
    vi.runAllTimers();
    expect(document.documentElement.scrollTop).toBe(0);

    disposeListeners();
    localStorage.setItem(POSITION_STORE + location.href, JSON.stringify({ r: "half" }));
    start();
    vi.runAllTimers();
    expect(document.documentElement.scrollTop).toBe(0);

    disposeListeners();
    localStorage.setItem(POSITION_STORE + location.href, JSON.stringify({ r: 2 }));
    start();
    vi.runAllTimers();
    // Clamped to the bottom instead of running past the content.
    expect(document.documentElement.scrollTop).toBe(2200);
  });
});

describe("SPA route changes", () => {
  it("pushState swaps in the new URL's annotation set and keeps the old one stored", () => {
    const api = start();
    const firstUrl = api.export().url;
    api.merge({ url: firstUrl, annotations: [annotation("a", "hello")] });
    expect(api.export().annotations).toHaveLength(1);

    history.pushState({}, "", "/article?page=2");

    expect(api.export().url).toBe(location.origin + "/article?page=2");
    expect(api.export().annotations).toEqual([]);
    const oldSlot = localStorage.getItem(ANNOTATION_STORE + firstUrl);
    expect(JSON.parse(oldSlot as string)).toHaveLength(1);

    // The new route has its own slot.
    api.merge({ url: api.export().url, annotations: [annotation("b", "second")] });
    const newSlot = localStorage.getItem(ANNOTATION_STORE + api.export().url);
    expect(JSON.parse(newSlot as string)).toHaveLength(1);
  });

  it("replaceState is tracked through the same hook", () => {
    const api = start();

    history.replaceState({}, "", "/article?page=3");

    expect(api.export().url).toBe(location.origin + "/article?page=3");
  });

  it("a corrupt stored annotation list is ignored instead of breaking the page", () => {
    localStorage.setItem(ANNOTATION_STORE + location.href, "{not json");

    const api = start();

    expect(api.export().annotations).toEqual([]);
  });
});

describe("the note card", () => {
  it("typing is saved after a pause and immediately on blur", () => {
    const api = start();
    api.setMode("note");
    const text = appendParagraph("note this phrase");
    selectText(text, 0, 4);
    selectAndCreate();

    const root = shadowOf(HOST_ID);
    const textarea = root.querySelector("textarea");
    if (!textarea) throw new Error("note card has no textarea");

    textarea.value = "我的想法";
    textarea.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(399);
    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("");

    vi.advanceTimersByTime(1);
    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("我的想法");

    // A value typed/pasted without a preceding input event is saved on blur.
    textarea.value = "改过的";
    textarea.dispatchEvent(new Event("blur"));
    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("改过的");
    expect(titlePayload("bnote-anno:").annotations[0].text).toBe("改过的");

    // A change made just before blur is saved by blur; its pause timer is
    // cancelled rather than writing a second time.
    textarea.value = "再改";
    textarea.dispatchEvent(new Event("input"));
    textarea.dispatchEvent(new Event("blur"));
    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("再改");
    vi.advanceTimersByTime(400);
    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("再改");
  });

  it("the card's remove button deletes only that annotation", () => {
    const api = start();
    appendParagraph("hello");
    api.merge({ url: api.export().url, annotations: [annotation("n", "hello", 0, "note")] });
    api.setMode("note");

    const button = shadowOf(HOST_ID).querySelector("button");
    if (!button) throw new Error("note card has no remove button");
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(api.export().annotations).toEqual([]);
    expect(localStorage.getItem(ANNOTATION_STORE + location.href)).toBeNull();
  });

  it("the note tool focuses an existing note card instead of stacking a new annotation", () => {
    const api = start();
    appendParagraph("hello");
    api.merge({ url: api.export().url, annotations: [annotation("n", "hello", 0, "note")] });
    api.setMode("note");

    window.getSelection()?.removeAllRanges();
    document.body.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, clientX: 5, clientY: 5 }),
    );
    vi.runAllTimers();

    const root = shadowOf(HOST_ID);
    expect(api.export().annotations).toHaveLength(1);
    expect(root.activeElement).toBe(root.querySelector("textarea"));
  });
});

describe("the translation card", () => {
  function openCard(api: AnnoApi): { id: number; doc: string } {
    api.setTranslate(true);
    const text = appendParagraph("a selected phrase");
    selectText(text, 0, 8);
    document.body.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 40 }),
    );
    vi.runAllTimers();
    const payload = JSON.parse(document.title.slice("bnote-translate:".length)) as {
      id: number;
      doc: string;
    };
    api.showTranslation(payload.id, payload.doc, { kind: "sentence", translation: "译文" });
    return payload;
  }

  it("the close button dismisses the card", () => {
    const api = start();
    openCard(api);

    const root = shadowOf(TRANSLATE_HOST_ID);
    const close = root.querySelector("button");
    if (!close) throw new Error("translation card has no close button");
    close.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(root.firstElementChild).toBeNull();
  });

  it('a "none" result closes a card that is still open', () => {
    const api = start();
    const { id, doc } = openCard(api);
    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).not.toBeNull();

    api.showTranslation(id, doc, { kind: "none" });

    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).toBeNull();
  });

  it("an error result without a message still explains that no translation was sent", () => {
    const api = start();
    api.setTranslate(true);
    const text = appendParagraph("three words");
    selectText(text, 0, 11);
    document.body.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 40 }),
    );
    vi.runAllTimers();
    const { id, doc } = JSON.parse(document.title.slice("bnote-translate:".length)) as {
      id: number;
      doc: string;
    };

    api.showTranslation(id, doc, { kind: "error" });

    const card = shadowOf(TRANSLATE_HOST_ID).firstElementChild as HTMLElement;
    expect(card.textContent).toContain("翻译失败");
    expect(card.textContent).toContain("未发送译文");
  });

  it("a result whose payload is not an object is dropped instead of blanking the card", () => {
    const api = start();
    api.setTranslate(true);
    const text = appendParagraph("kept card");
    selectText(text, 0, 4);
    document.body.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 40 }),
    );
    vi.runAllTimers();
    const { id, doc } = JSON.parse(document.title.slice("bnote-translate:".length)) as {
      id: number;
      doc: string;
    };

    api.showTranslation(id, doc, "nope");

    const card = shadowOf(TRANSLATE_HOST_ID).firstElementChild as HTMLElement;
    expect(card.textContent).toContain("查询中");
  });

  it("a page scroll, a pointerdown outside and Escape all close it; events inside it do not", () => {
    const api = start();
    openCard(api);
    const translateHost = document.getElementById(TRANSLATE_HOST_ID);
    if (!translateHost) throw new Error("translation host did not mount");

    translateHost.dispatchEvent(new Event("scroll"));
    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).not.toBeNull();
    translateHost.dispatchEvent(new Event("pointerdown"));
    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).not.toBeNull();

    window.dispatchEvent(new Event("scroll"));
    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).toBeNull();

    openCard(api);
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).toBeNull();

    openCard(api);
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(shadowOf(TRANSLATE_HOST_ID).firstElementChild).toBeNull();
  });
});

describe("layout and interaction fallbacks", () => {
  it("without shadow DOM the highlights and the shade still mount as plain children", () => {
    const proto = HTMLElement.prototype as unknown as { attachShadow?: unknown };
    const saved = proto.attachShadow;
    proto.attachShadow = undefined;
    try {
      const api = start();
      api.setMode("highlight");

      const host = document.getElementById(HOST_ID);
      expect(host?.shadowRoot).toBeNull();
      expect(host?.childElementCount).toBe(1);
      const shadeHost = document.getElementById(SHADE_HOST_ID);
      expect(shadeHost?.shadowRoot).toBeNull();
      expect(shadeHost?.childElementCount).toBe(3);
    } finally {
      proto.attachShadow = saved;
    }
  });

  it("a page whose scroll lives in an element, not the document root, is still turned by step", () => {
    // The document itself does not scroll here (600 <= viewport + 1), so the
    // runtime falls back to the scrollable element under the viewport center
    // (the integration harness reports the body for elementFromPoint).
    makeScrollable(600, 600);
    document.body.style.overflowY = "auto";
    Object.defineProperty(document.body, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(document.body, "clientHeight", { configurable: true, value: 300 });

    const api = start();

    expect(api.page(1)).toBe(true);
    // The body is the document's scroller, so one page is half the viewport.
    expect(document.body.scrollTop).toBe(384);
  });

  it("a page turn snaps the split line to a text line edge when the engine can measure one", () => {
    const api = start();
    const text = appendParagraph("abcdefghij");
    // Line box crossing the split at 384: bottom edge 6px below, within the 2% tolerance.
    Range.prototype.getClientRects = function stubbed(): DOMRectList {
      return rectList([fakeRect(0, 370, 100, 20)]);
    };
    documentWithCaret.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.selectNodeContents(text);
      return range;
    };

    api.page(1);

    expect(document.documentElement.scrollTop).toBe(390);
  });

  it("a page-turn key inside a contenteditable editor belongs to the editor", () => {
    const api = start();
    api.setKeys(["k"], ["j"]);
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.appendChild(editor);

    const event = new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true });
    editor.dispatchEvent(event);

    expect(document.documentElement.scrollTop).toBe(0);
    expect(event.defaultPrevented).toBe(false);
  });

  it("injecting the runtime twice keeps a single instance and registers no second listener set", () => {
    const api = start();
    const registered = listeners.length;

    webAnnotationRuntime(HELPERS);

    expect((window as unknown as { __bnoteAnno?: AnnoApi }).__bnoteAnno).toBe(api);
    expect(listeners.length).toBe(registered);
  });

  it("a click right after creating an annotation is swallowed, later clicks are not", () => {
    const api = start();
    api.setMode("highlight");
    const text = appendParagraph("click guard");
    selectText(text, 0, 5);
    selectAndCreate();

    const link = document.createElement("a");
    link.href = "/x";
    document.body.appendChild(link);
    const early = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      clientX: 500,
      clientY: 500,
    });
    link.dispatchEvent(early);
    expect(early.defaultPrevented).toBe(true);

    vi.advanceTimersByTime(600);
    const later = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      clientX: 500,
      clientY: 500,
    });
    link.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });
});

describe("the text stream the offsets come from", () => {
  it("script and style text is not part of the offsets", () => {
    const api = start();
    api.setMode("highlight");
    const style = document.createElement("style");
    style.textContent = "p { color: red; }";
    document.body.appendChild(style);
    const text = appendParagraph("visible words");

    selectText(text, 0, 7);
    selectAndCreate();

    expect(api.export().annotations[0]).toMatchObject({ quote: "visible", offset: 0 });
  });

  it("a selection anchored on an element resolves to the contained text offsets", () => {
    const api = start();
    api.setMode("highlight");
    const paragraph = document.createElement("p");
    const first = document.createTextNode("abc");
    const span = document.createElement("span");
    const inside = document.createTextNode("def");
    span.appendChild(inside);
    const last = document.createTextNode("ghi");
    paragraph.append(first, span, last);
    document.body.appendChild(paragraph);
    const selection = window.getSelection();
    if (!selection) throw new Error("no selection");

    // Element container with offset 0: the first contained text entry.
    let range = document.createRange();
    range.setStart(paragraph, 0);
    range.setEnd(inside, 3);
    selection.removeAllRanges();
    selection.addRange(range);
    selectAndCreate();

    // Element container pointing at a child: that child's first text entry,
    // and an offset past the children: the last entry's end.
    range = document.createRange();
    range.setStart(paragraph, 1);
    range.setEnd(paragraph, 3);
    selection.removeAllRanges();
    selection.addRange(range);
    selectAndCreate();

    const quotes = api.export().annotations.map((a) => a.quote);
    expect(quotes).toEqual(["abcdef", "defghi"]);
  });

  it("a selection starting in a skipped text node creates nothing", () => {
    const api = start();
    api.setMode("highlight");
    const style = document.createElement("style");
    style.textContent = "hidden";
    document.body.appendChild(style);
    const text = appendParagraph("shown");
    const selection = window.getSelection();
    if (!selection) throw new Error("no selection");
    const range = document.createRange();
    range.setStart(style.firstChild as Text, 0);
    range.setEnd(text, 3);
    selection.removeAllRanges();
    selection.addRange(range);

    selectAndCreate();

    expect(api.export().annotations).toEqual([]);
  });

  it("without crypto.randomUUID annotation ids are still unique-shaped", () => {
    vi.stubGlobal("crypto", {});
    const api = start();
    api.setMode("highlight");
    const text = appendParagraph("fallback id");
    selectText(text, 0, 8);

    selectAndCreate();

    expect(api.export().annotations[0].id).toMatch(/^web-[0-9a-z]+-[0-9a-z]+$/);
  });
});

describe("page lifecycle", () => {
  it("leaving the page flushes note text typed inside the debounce window", () => {
    const api = start();
    appendParagraph("hello");
    api.merge({ url: api.export().url, annotations: [annotation("n", "hello", 0, "note")] });
    api.setMode("note");
    const textarea = shadowOf(HOST_ID).querySelector("textarea");
    if (!textarea) throw new Error("note card has no textarea");
    textarea.value = "离开前";

    textarea.dispatchEvent(new Event("input"));
    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("");

    window.dispatchEvent(new Event("pagehide"));

    expect(
      JSON.parse(localStorage.getItem(ANNOTATION_STORE + location.href) as string)[0].text,
    ).toBe("离开前");
    expect(titlePayload("bnote-anno:").annotations[0].text).toBe("离开前");
  });

  it("load and DOMContentLoaded redraw stored annotations and a resize re-measures them", () => {
    appendParagraph("hello world");
    localStorage.setItem(
      ANNOTATION_STORE + location.href,
      JSON.stringify([annotation("a", "hello", 0)]),
    );
    const api = start();

    document.dispatchEvent(new Event("DOMContentLoaded"));
    window.dispatchEvent(new Event("load"));
    vi.runAllTimers();
    expect(shadowOf(HOST_ID).childElementCount).toBeGreaterThan(0);

    window.dispatchEvent(new Event("resize"));
    vi.runAllTimers();
    expect(api.export().annotations).toHaveLength(1);
    expect(shadowOf(HOST_ID).childElementCount).toBeGreaterThan(0);
  });
});
