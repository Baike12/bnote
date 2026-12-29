import { locateQuote, textPointAt } from "@/study/webAnnotations";
import { mergeLineRects } from "@/study/pdfAnnotations";
import {
  HIGHLIGHT_CONTEXT,
  MAX_QUOTE,
  type AgentHighlight,
  type HighlightAnchor,
} from "./highlights";

/**
 * DOM side of the agent highlights: the rendered text stream of a message and
 * the mapping between a selection (a Range) and a stored anchor.
 *
 * Everything a highlight is drawn from is derived from the live DOM, so the
 * same functions serve a freshly streamed reply, a virtualized row that just
 * remounted and a session restored from disk. The text stream is what the
 * reader sees — the same model as the web annotations in the study column —
 * and it skips the parts of a message that are not prose: code previews,
 * diagrams and the highlight layer itself.
 */
export interface TextEntry {
  node: Text;
  start: number;
  end: number;
}

export interface TextStream {
  text: string;
  entries: TextEntry[];
}

const SKIP_SELECTOR =
  "script, style, noscript, textarea, option, .agent-html-preview, .agent-mermaid, .agent-hl-layer";

/** The rendered markdown blocks of one message; code, html previews and diagrams are separate children. */
export function proseRoots(mdRoot: Element): Element[] {
  return Array.from(mdRoot.querySelectorAll(".agent-md-text"));
}

/** Concatenates the visible text of `roots` into one stream with a text-node map for offset lookups. */
export function collectText(roots: readonly Element[]): TextStream {
  const parts: string[] = [];
  const entries: TextEntry[] = [];
  let offset = 0;
  for (const root of roots) {
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      const value = text.data;
      if (!value) continue;
      // The walker's root is an element, so every text node it yields has an element parent.
      const parent = text.parentElement as Element;
      if (parent.closest(SKIP_SELECTOR)) continue;
      // Hidden text (a collapsed block, a closed fold) must stay out of the
      // stream, or every offset after it drifts.
      const probe = doc.createRange();
      probe.selectNodeContents(text);
      if (probe.getClientRects().length === 0) continue;
      entries.push({ node: text, start: offset, end: offset + value.length });
      parts.push(value);
      offset += value.length;
    }
  }
  return { text: parts.join(""), entries };
}

/** A DOM point → offset in the stream; null when the point is outside every collected text node. */
export function offsetOfPoint(
  entries: readonly TextEntry[],
  container: Node,
  offset: number,
): number | null {
  if (container.nodeType === Node.TEXT_NODE) {
    const entry = entries.find((e) => e.node === container);
    return entry ? entry.start + Math.min(offset, entry.node.data.length) : null;
  }
  const inside = entries.filter((entry) => container.contains(entry.node));
  const first = inside[0];
  if (!first) return null;
  if (offset <= 0) return first.start;
  const child = container.childNodes[offset];
  if (child) {
    const under = inside.find((entry) => child === entry.node || child.contains(entry.node));
    if (under) return under.start;
  }
  return inside[inside.length - 1].end;
}

/**
 * A selection → anchor. Leading and trailing whitespace is dropped (a drag
 * usually overshoots by a space), the quote is capped, and null means the
 * selection touched something that is not prose text.
 */
export function anchorOfRange(roots: readonly Element[], range: Range): HighlightAnchor | null {
  const stream = collectText(roots);
  const start0 = offsetOfPoint(stream.entries, range.startContainer, range.startOffset);
  const end0 = offsetOfPoint(stream.entries, range.endContainer, range.endOffset);
  if (start0 === null || end0 === null || end0 <= start0) return null;
  let start = start0;
  let end = end0;
  while (start < end && /\s/.test(stream.text.charAt(start))) start += 1;
  while (end > start && /\s/.test(stream.text.charAt(end - 1))) end -= 1;
  if (end <= start) return null;
  if (end - start > MAX_QUOTE) end = start + MAX_QUOTE;
  const quote = stream.text.slice(start, end);
  return {
    quote,
    prefix: stream.text.slice(Math.max(0, start - HIGHLIGHT_CONTEXT), start),
    suffix: stream.text.slice(end, end + HIGHLIGHT_CONTEXT),
    offset: start,
  };
}

/** An anchor → the range it covers in the current stream; null when the text no longer matches. */
export function rangeOfAnchor(stream: TextStream, anchor: HighlightAnchor): Range | null {
  const start = locateQuote(stream.text, anchor.quote, anchor.offset, anchor.prefix, anchor.suffix);
  if (start < 0) return null;
  const from = textPointAt(stream.entries, start, "start");
  const to = textPointAt(stream.entries, start + anchor.quote.length, "end");
  if (!from || !to) return null;
  try {
    const range = from.node.ownerDocument.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    return range;
  } catch {
    return null;
  }
}

/**
 * Draws the marks of one markdown message into its layer. The layer is a child
 * of the message box, so the marks are laid out in the message's own
 * coordinates: they scroll with the text and leave with the row when the
 * transcript virtualizes it away. Anchors that no longer match the text are
 * skipped, never misplaced.
 */
export function paintMarks(
  container: HTMLElement | null,
  layer: HTMLElement | null,
  list: readonly AgentHighlight[],
): void {
  if (!container || !layer) return;
  layer.replaceChildren();
  if (list.length === 0) return;
  const roots = proseRoots(container);
  if (roots.length === 0) return;
  const stream = collectText(roots);
  const box = container.getBoundingClientRect();
  const frag = container.ownerDocument.createDocumentFragment();
  for (const highlight of list) {
    const range = rangeOfAnchor(stream, highlight);
    if (!range) continue;
    const boxes = Array.from(range.getClientRects())
      .filter((r) => r.width > 1 && r.height > 1)
      .map((r) => ({ x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height }));
    if (boxes.length === 0) continue;
    for (const r of mergeLineRects(boxes, 8)) {
      const mark = container.ownerDocument.createElement("span");
      mark.className = "agent-hl-mark";
      mark.dataset.hlId = highlight.id;
      mark.style.left = `${r.x}px`;
      mark.style.top = `${r.y}px`;
      mark.style.width = `${r.w}px`;
      mark.style.height = `${r.h}px`;
      frag.appendChild(mark);
    }
  }
  layer.replaceChildren(frag);
}
