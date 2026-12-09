import { type PageMetric } from "@/study/readPositions";
import { snapScrollTopToLine } from "@/study/reading";
import { normalizeRects, type BoxLike, type NormRect } from "@/study/pdfAnnotations";

// ---------------------------------------------------------------------------
// Crop selection
// ---------------------------------------------------------------------------

/** The position of every page inside the scroll content; one batched layout read, called when the scrolling stopped or when landing. */
export function pageMetrics(scroll: HTMLElement, pages: Map<number, HTMLDivElement>): PageMetric[] {
  const offset = scroll.scrollTop - scroll.getBoundingClientRect().top;
  const out: PageMetric[] = [];
  for (const [page, el] of pages) {
    const rect = el.getBoundingClientRect();
    out.push({ page, top: rect.top + offset, height: rect.height });
  }
  return out;
}

export function clampPx(value: number, size: number): number {
  return Math.min(size, Math.max(0, value));
}

/** One rendered run of the text layer: a client rectangle together with the span that paints it. */
export interface TextLine extends BoxLike {
  span: HTMLSpanElement;
}

/** Every non-empty client rectangle of every span; a wrapped run keeps one entry per visual line. */
export function textLines(textDiv: HTMLElement): TextLine[] {
  const out: TextLine[] = [];
  for (const span of textDiv.querySelectorAll("span")) {
    for (const r of span.getClientRects()) {
      if (r.width <= 0.5 || r.height <= 0.5) continue;
      out.push({ span, left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  }
  return out;
}

/** The client rectangles of all spans of the text layer; used to take the line of a single click. */
export function spanRects(textDiv: HTMLElement): BoxLike[] {
  return textLines(textDiv).map(({ left, top, right, bottom }) => ({ left, top, right, bottom }));
}

// ---------------------------------------------------------------------------
// Selection -> highlight
// ---------------------------------------------------------------------------

/** A caret position inside a text layer: the only kind of range boundary a highlight may be built from. */
export interface TextBoundary {
  node: Text;
  offset: number;
}

/** A viewport point (client coordinates), e.g. where the pointer was pressed or released. */
export interface CaretPoint {
  x: number;
  y: number;
}

function isTextInLayer(node: Node | null): node is Text {
  if (!node || node.nodeType !== Node.TEXT_NODE) return false;
  return node.parentElement?.closest(".textLayer") != null;
}

/**
 * The caret nearest a viewport point, inside a text layer.
 *
 * A point outside the glyphs (a margin, the gap between two lines) has no
 * text there; the nearest run is taken and the point is clamped into it.
 * The caret is asked from the browser, which resolves the character under
 * the clamped point; without that API the run's near edge is used.
 */
export function caretAtPoint(textDiv: HTMLElement, point: CaretPoint): TextBoundary | null {
  const lines = textLines(textDiv);
  if (lines.length === 0) return null;
  let best = lines[0];
  let bestScore = Infinity;
  for (const line of lines) {
    const dy =
      point.y < line.top ? line.top - point.y : point.y > line.bottom ? point.y - line.bottom : 0;
    const dx =
      point.x < line.left ? line.left - point.x : point.x > line.right ? point.x - line.right : 0;
    // Nearest line first; on that line, the nearest run.
    const score = dy * 10000 + dx;
    if (score < bestScore) {
      bestScore = score;
      best = line;
    }
  }
  const x = Math.min(Math.max(point.x, best.left + 1), Math.max(best.left + 1, best.right - 1));
  const y = Math.min(Math.max(point.y, best.top + 1), Math.max(best.top + 1, best.bottom - 1));
  const fromCaret = caretAt(x, y);
  if (fromCaret) return fromCaret;
  const text = best.span.firstChild;
  if (!(text instanceof Text)) return null;
  const length = text.length;
  return { node: text, offset: x < (best.left + best.right) / 2 ? 0 : length };
}

function caretAt(x: number, y: number): TextBoundary | null {
  const doc = document as Document & {
    caretRangeFromPoint?(x: number, y: number): Range | null;
    caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null;
  };
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range && isTextInLayer(range.startContainer)) {
    return { node: range.startContainer, offset: range.startOffset };
  }
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position && isTextInLayer(position.offsetNode)) {
    return { node: position.offsetNode, offset: position.offset };
  }
  return null;
}

/**
 * Resolve one boundary of the browser selection to a text caret.
 *
 * A text node inside any text layer is already a caret and is kept as is
 * (a selection across pages starts on another page). Anything else is an
 * element — the page box, the text layer container, the paper itself — and
 * a range bounded by an element covers every text run between in DOM order,
 * so the whole rest of the page would become the highlight. Only the pointer
 * position tells where the reader actually stopped, so that is what the
 * boundary is resolved from; without a pointer (a keyboard selection) the
 * boundary is refused rather than guessed.
 */
export function selectionBoundary(
  node: Node | null,
  offset: number,
  textDiv: HTMLElement,
  point: CaretPoint | null,
): TextBoundary | null {
  if (isTextInLayer(node)) {
    return { node, offset: Math.min(Math.max(offset, 0), node.length) };
  }
  return point ? caretAtPoint(textDiv, point) : null;
}

function boundaryBefore(a: TextBoundary, b: TextBoundary): boolean {
  if (a.node === b.node) return a.offset <= b.offset;
  return (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/**
 * The part of the selection that falls on this page, as page ratios.
 *
 * Both boundaries are resolved to text carets first (see selectionBoundary):
 * the rectangles of a range bounded by a container include the container box
 * and every interleaved run, which is how a two-line drag used to become a
 * page-wide highlight.
 */
export function selectionRects(
  sel: Selection | null,
  textDiv: HTMLElement,
  pageRect: BoxLike,
  press: CaretPoint | null,
  release: CaretPoint | null,
): NormRect[] {
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return [];
  const anchor = selectionBoundary(sel.anchorNode, sel.anchorOffset, textDiv, press);
  const focus = selectionBoundary(sel.focusNode, sel.focusOffset, textDiv, release);
  if (!anchor || !focus) return [];
  const [start, end] = boundaryBefore(anchor, focus) ? [anchor, focus] : [focus, anchor];
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  if (range.collapsed) return [];
  const boxes = Array.from(range.getClientRects()).filter(
    (r) =>
      r.width > 0.5 &&
      r.height > 0.5 &&
      r.bottom > pageRect.top &&
      r.top < pageRect.bottom &&
      r.right > pageRect.left &&
      r.left < pageRect.right,
  );
  return normalizeRects(boxes, pageRect);
}

/** The text lines at the boundary: only the spans of the text layer of the current page that intersect the boundary are measured. When the boundary falls into a page gap or the margin there is no intersecting line and an empty array is returned (the original landing spot is kept). */
export function lineBandsAtY(
  scroll: HTMLElement,
  y: number,
): Array<{ top: number; bottom: number }> {
  for (const page of scroll.querySelectorAll<HTMLElement>(".pdf-page")) {
    const pageRect = page.getBoundingClientRect();
    if (pageRect.top > y || pageRect.bottom < y) continue;
    const textDiv = page.querySelector<HTMLElement>(".textLayer");
    if (!textDiv) return [];
    return spanRects(textDiv)
      .filter(
        (r) => r.bottom > y && r.top < y && r.right > pageRect.left && r.left < pageRect.right,
      )
      .map((r) => ({ top: r.top, bottom: r.bottom }));
  }
  return [];
}

/** Measures the text lines at the real DOM position of the boundary and computes the fine tuned landing spot. */
export function snapFlipToLine(scroll: HTMLElement, nominal: number, step: number): number {
  const wrap = scroll.parentElement;
  const guide = wrap?.querySelector<HTMLElement>(".pdf-read-guide") ?? null;
  const height = (guide ?? scroll).clientHeight;
  const top = (guide ?? scroll).getBoundingClientRect().top;
  // The rounding matches --read-old: the end of the shadow and the measured boundary are the same line.
  const old = Math.round((1 - step) * 100);
  const boundary = top + (height * old) / 100;
  const viewport = scroll.clientHeight;
  return snapScrollTopToLine(
    nominal,
    viewport,
    scroll.scrollHeight,
    boundary,
    lineBandsAtY(scroll, boundary),
    viewport * 0.02,
  );
}

// ---------------------------------------------------------------------------
// Outline tree
// ---------------------------------------------------------------------------
