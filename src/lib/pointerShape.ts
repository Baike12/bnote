/**
 * Pointer shapes: what the page asks the native layer to show.
 *
 * The pointer shape has exactly one owner: the CSS of the element under the
 * pointer. This module turns that CSS (plus the handful of facts the browser
 * uses to resolve `auto`) into one token the native layer can paint. It holds
 * no state and touches no IPC, so both the app and a framed preview document
 * can use it.
 *
 * Why the page resolves instead of the engine: WKWebView re-derives the cursor
 * in its web process and ships it to the UI process on every mouse move, where
 * it is dropped unless the view is in the active key window, no cursor rect is
 * active, the window is topmost under the mouse and the hit view descends from
 * the web view. A dropped request leaves the previous shape on screen until the
 * next one survives. Resolving in the page makes the shape independent of that
 * pipeline.
 */

/** A shape the native layer paints. The set is closed: unknown CSS falls back to `arrow`. */
export type CursorShape =
  | "arrow"
  | "text"
  | "vertical-text"
  | "pointer"
  | "context-menu"
  | "crosshair"
  | "cell"
  | "help"
  | "wait"
  | "not-allowed"
  | "grab"
  | "grabbing"
  | "col-resize"
  | "row-resize"
  | "nwse-resize"
  | "nesw-resize"
  | "zoom-in"
  | "zoom-out"
  | "copy"
  | "none";

/** What the page resolved at the pointer: a system shape, or an image cursor. */
export type PointerCursor =
  | { kind: "shape"; shape: CursorShape }
  | { kind: "image"; url: string; hotX: number; hotY: number; fallback: CursorShape };

/**
 * The facts the browser's `cursor: auto` depends on, gathered at one point.
 * `cursor` is the computed `cursor` value of the hit element (or of its
 * `::before` / `::after` when that is the one asking for a shape).
 */
export interface CursorFacts {
  cursor: string;
  /** Document URL, so a relative `url(...)` cursor can be fetched from the app. */
  base: string;
  /** The point is over a link (and not inside an editable field). */
  link: boolean;
  /** The point is inside an editable field. */
  editable: boolean;
  /** The point is over selectable text. */
  text: boolean;
  /** The point is on a scrollbar. */
  scrollbar: boolean;
}

const KEYWORDS: Record<string, CursorShape> = {
  auto: "arrow",
  default: "arrow",
  text: "text",
  "vertical-text": "vertical-text",
  pointer: "pointer",
  "context-menu": "context-menu",
  crosshair: "crosshair",
  cell: "cell",
  help: "help",
  wait: "wait",
  progress: "wait",
  "not-allowed": "not-allowed",
  "no-drop": "not-allowed",
  grab: "grab",
  grabbing: "grabbing",
  move: "grab",
  "all-scroll": "grab",
  "col-resize": "col-resize",
  "ew-resize": "col-resize",
  "e-resize": "col-resize",
  "w-resize": "col-resize",
  "row-resize": "row-resize",
  "ns-resize": "row-resize",
  "n-resize": "row-resize",
  "s-resize": "row-resize",
  "nwse-resize": "nwse-resize",
  "se-resize": "nwse-resize",
  "nw-resize": "nwse-resize",
  "nesw-resize": "nesw-resize",
  "ne-resize": "nesw-resize",
  "sw-resize": "nesw-resize",
  "zoom-in": "zoom-in",
  "zoom-out": "zoom-out",
  copy: "copy",
  alias: "copy",
  none: "none",
};

/** The shape a CSS keyword asks for, with `auto` resolved from the facts. */
function keywordShape(keyword: string, facts: CursorFacts): CursorShape {
  if (keyword === "auto") {
    // The engine's own order (EventHandler::selectCursor): a scrollbar is an
    // arrow, a link is a hand, an editable field or a text renderer is an
    // I-beam, anything else is an arrow.
    if (facts.scrollbar) return "arrow";
    if (facts.link && !facts.editable) return "pointer";
    if (facts.editable || facts.text) return "text";
    return "arrow";
  }
  return KEYWORDS[keyword] ?? "arrow";
}

/**
 * Parses an image cursor declaration: `url("x.png") 12 12, text`.
 * Returns null when the declaration has no usable url, so the caller can fall
 * back to the trailing keyword.
 */
function parseImageCursor(raw: string, base: string): PointerCursor | null {
  const open = raw.search(/url\(/i);
  if (open === -1) return null;
  const close = raw.indexOf(")", open);
  if (close === -1) return null;
  let inner = raw.slice(open + 4, close).trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    inner = inner.slice(1, -1);
  }
  if (!inner) return null;
  let url = inner;
  try {
    url = new URL(inner, base || undefined).href;
  } catch {
    // A relative url with no base stays as written: the fetch will fail and
    // the owner falls back to the shape, never to a broken cursor.
  }
  // Hot spot: two optional lengths between the url and the comma, in pixels.
  const rest = raw.slice(close + 1).split(",")[0] ?? "";
  const numbers = rest.match(/-?\d+(\.\d+)?/g) ?? [];
  const hotX = numbers.length > 0 ? Number(numbers[0]) : 0;
  const hotY = numbers.length > 1 ? Number(numbers[1]) : hotX;
  const tail = raw
    .slice(close + 1)
    .split(",")
    .slice(1)
    .join(",")
    .trim()
    .toLowerCase();
  const fallback = KEYWORDS[tail] ?? "arrow";
  return {
    kind: "image",
    url,
    hotX: Number.isFinite(hotX) ? hotX : 0,
    hotY: Number.isFinite(hotY) ? hotY : 0,
    fallback,
  };
}

/** The cursor a set of facts resolves to. */
export function cursorFromFacts(facts: CursorFacts): PointerCursor {
  // Only the keyword is case-insensitive: a `url(...)` is case-sensitive (a
  // base64 data URL, a hashed asset path), so the declaration keeps its case
  // and the lowercased copy is used for keywords alone.
  const raw = facts.cursor.trim();
  const lower = raw.toLowerCase();
  if (lower.startsWith("url(")) {
    const image = parseImageCursor(raw, facts.base);
    if (image) return image;
    // A malformed image declaration keeps the keyword that follows it.
    const tail = lower.split(",").pop()?.trim() ?? "";
    return { kind: "shape", shape: keywordShape(tail, facts) };
  }
  return { kind: "shape", shape: keywordShape(lower, facts) };
}

/**
 * Gathers the facts at a point in `win`'s document.
 *
 * Self-contained on purpose (no module references): the framed preview
 * document carries a copy of this function as text, so the resolver stays one
 * implementation even though the frame cannot import the app's modules.
 */
export function collectCursorFacts(win: Window, x: number, y: number): CursorFacts | null {
  const doc = win.document;
  const el = doc.elementFromPoint(x, y);
  if (!el) return null;

  // A pseudo-element can carry the cursor of an otherwise plain element (a
  // resizer's extended hit area). The element's own value wins when it has one.
  let cursor = win.getComputedStyle(el).cursor;
  if (!cursor || cursor === "auto") {
    for (const pseudo of ["::before", "::after"]) {
      const style = win.getComputedStyle(el, pseudo);
      if (style.content && style.content !== "none" && style.cursor && style.cursor !== "auto") {
        cursor = style.cursor;
        break;
      }
    }
  }
  if (!cursor) cursor = "auto";

  // SVG elements are not HTMLElements: they have no editable state and no
  // scrollbar, and reading those fields off one would yield undefined.
  const html = el instanceof HTMLElement ? el : null;
  const field = el.closest("input, textarea, select") !== null;
  // `isContentEditable` resolves inheritance and `contenteditable="false"`
  // correctly wherever it exists; the attribute walk is the fallback.
  const richEditable =
    html !== null && typeof html.isContentEditable === "boolean"
      ? html.isContentEditable
      : el.closest("[contenteditable]") !== null;
  const editable = field || richEditable;
  const link = !editable && el.closest("a[href], area[href]") !== null;

  const style = win.getComputedStyle(el);
  let scrollbar = false;
  const borderX =
    (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
  const borderY =
    (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  const barX = html ? html.offsetWidth - html.clientWidth - borderX : 0;
  const barY = html ? html.offsetHeight - html.clientHeight - borderY : 0;
  if (barX > 0 || barY > 0) {
    const box = el.getBoundingClientRect();
    const right = box.right - (parseFloat(style.borderRightWidth) || 0);
    const bottom = box.bottom - (parseFloat(style.borderBottomWidth) || 0);
    if (barX > 0 && x >= right - barX && x <= right + 1) scrollbar = true;
    if (barY > 0 && y >= bottom - barY && y <= bottom + 1) scrollbar = true;
  }

  let text = false;
  if (!editable && !scrollbar) {
    const caret = doc as Document & {
      caretRangeFromPoint?: (clientX: number, clientY: number) => Range | null;
    };
    const range = caret.caretRangeFromPoint ? caret.caretRangeFromPoint(x, y) : null;
    const node = range ? range.startContainer : null;
    const parent = node && node.nodeType === 3 ? node.parentElement : null;
    if (parent) {
      const parentStyle = win.getComputedStyle(parent);
      const select = (parentStyle.userSelect || parentStyle.getPropertyValue("user-select")) ?? "";
      if (select !== "none") {
        // The caret snaps to the nearest text position; only a point inside a
        // text box is over text.
        const box = doc.createRange();
        box.selectNodeContents(node as Node);
        const rects = box.getClientRects();
        for (let i = 0; i < rects.length; i += 1) {
          const rect = rects[i];
          if (
            x >= rect.left - 1 &&
            x <= rect.right + 1 &&
            y >= rect.top - 1 &&
            y <= rect.bottom + 1
          ) {
            text = true;
            break;
          }
        }
      }
    }
  }

  return {
    cursor,
    base: win.location && win.location.href ? win.location.href : "",
    link,
    editable,
    text,
    scrollbar,
  };
}

/** A stable identity for one resolved cursor: what the native layer compares. */
export function cursorKey(cursor: PointerCursor): string {
  return cursor.kind === "shape"
    ? cursor.shape
    : `url(${cursor.url}) ${cursor.hotX} ${cursor.hotY} ${cursor.fallback}`;
}
