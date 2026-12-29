import { mergeLineRects } from "@/study/pdfAnnotations";
import { locateQuote, textPointAt } from "@/study/webAnnotations";

/**
 * The highlight runtime of the agent panel's `html` preview frames.
 *
 * A preview is a sandboxed iframe with an opaque origin (`agent-preview://`,
 * no `allow-same-origin`): the panel cannot reach its DOM, so the highlight
 * logic runs inside the frame, like the study column's web annotations run
 * inside the native page webview. The frame owns the selection and the marks;
 * the panel owns the stored list. The two talk over the preview's postMessage
 * channel (the token ties every message to one frame):
 *
 *   panel → frame: `{ highlights, mode }` — the anchors of this document and
 *                  whether the highlight tool is on;
 *   frame → panel: `{ highlights }` — the full list after a change (creation
 *                  or click removal); the frame has no other writer.
 *
 * Anchors are quoted text + context + offset in the frame's rendered text
 * stream, resolved again on every paint: the frame reloads whenever the html
 * source changes (a streaming reply, a remount of a virtualized row), and the
 * panel pushes the list back into the fresh document.
 *
 * The function is serialized into the preview document (`toString`), so it
 * must stay self-contained: everything it needs arrives through `helpers`.
 */
export interface PreviewHighlightHelpers {
  flag: string;
  token: string;
  locateQuote: typeof locateQuote;
  textPointAt: typeof textPointAt;
  mergeLineRects: typeof mergeLineRects;
  cursorHighlight: string;
}

export interface PreviewAnchor {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  offset: number;
  createdAt: number;
}

export function previewHighlightRuntime(helpers: PreviewHighlightHelpers): void {
  const HOST_ID = "bnote-preview-hl-host";
  const CONTEXT = 40;
  const MAX_QUOTE = 2000;
  const SKIP = "script, style, noscript, textarea, option";
  let mode: string | null = null;
  let items: PreviewAnchor[] = [];
  let host: HTMLElement | null = null;
  let layer: HTMLElement | null = null;
  let hitRects: Array<{ id: string; x: number; y: number; w: number; h: number }> = [];
  /** -1 = no suppression pending (0 would collide with a clock that starts at 0). */
  let suppressClickUntil = -1;
  let paintTimer: ReturnType<typeof setTimeout> | null = null;
  let observer: MutationObserver | null = null;
  let cursorSheet: CSSStyleSheet | null = null;

  type Stream = { text: string; entries: Array<{ node: Text; start: number; end: number }> };

  function normalize(value: unknown): PreviewAnchor[] {
    if (!Array.isArray(value)) return [];
    const out: PreviewAnchor[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const id = typeof r.id === "string" ? r.id : "";
      const quote = typeof r.quote === "string" ? r.quote : "";
      if (!id || !quote.trim()) continue;
      out.push({
        id,
        quote: quote.slice(0, MAX_QUOTE),
        prefix: typeof r.prefix === "string" ? r.prefix.slice(-CONTEXT) : "",
        suffix: typeof r.suffix === "string" ? r.suffix.slice(0, CONTEXT) : "",
        offset:
          typeof r.offset === "number" && isFinite(r.offset) && r.offset > 0
            ? Math.floor(r.offset)
            : 0,
        createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
      });
    }
    return out;
  }

  function newId(): string {
    return `hl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /** The mark layer, in its own shadow root so the page's CSS cannot touch it. */
  function ensureLayer(): HTMLElement {
    if (host && host.isConnected && layer) return layer;
    host = document.createElement("div");
    host.id = HOST_ID;
    const hs = host.style;
    hs.position = "absolute";
    hs.left = "0";
    hs.top = "0";
    hs.width = "0";
    hs.height = "0";
    hs.overflow = "visible";
    hs.pointerEvents = "none";
    hs.zIndex = "2147483646";
    layer = document.createElement("div");
    host.attachShadow({ mode: "open" }).appendChild(layer);
    document.documentElement.appendChild(host);
    return layer;
  }

  /** The rendered text of the page, hidden and non-content nodes left out. */
  function collect(): Stream {
    const parts: string[] = [];
    const entries: Array<{ node: Text; start: number; end: number }> = [];
    let offset = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      const value = text.data;
      if (!value) continue;
      // The walker's root is body, so every text node it yields has an element parent.
      const el = text.parentElement as Element;
      if (el.closest("#" + HOST_ID) || el.closest(SKIP)) continue;
      const probe = document.createRange();
      probe.selectNodeContents(text);
      if (probe.getClientRects().length === 0) continue;
      entries.push({ node: text, start: offset, end: offset + value.length });
      parts.push(value);
      offset += value.length;
    }
    return { text: parts.join(""), entries };
  }

  /** A DOM point → offset in the stream; null when the point is outside every collected text node. */
  function offsetOfPoint(
    entries: Stream["entries"],
    container: Node,
    offset: number,
  ): number | null {
    if (container.nodeType === 3) {
      const entry = entries.find((e) => e.node === container);
      return entry ? entry.start + Math.min(offset, entry.node.data.length) : null;
    }
    const inside = entries.filter((e) => container.contains(e.node));
    const first = inside[0];
    if (!first) return null;
    if (offset <= 0) return first.start;
    const child = container.childNodes[offset];
    if (child) {
      const under = inside.find((e) => child === e.node || child.contains(e.node));
      if (under) return under.start;
    }
    return inside[inside.length - 1].end;
  }

  function rangeOf(a: PreviewAnchor, info: Stream): Range | null {
    const start = helpers.locateQuote(info.text, a.quote, a.offset, a.prefix, a.suffix);
    if (start < 0) return null;
    const from = helpers.textPointAt(info.entries, start, "start");
    const to = helpers.textPointAt(info.entries, start + a.quote.length, "end");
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

  function paint(): void {
    const layerEl = ensureLayer();
    const info = collect();
    const sx = window.scrollX;
    const sy = window.scrollY;
    const frag = document.createDocumentFragment();
    const nextHits: Array<{ id: string; x: number; y: number; w: number; h: number }> = [];
    for (const a of items) {
      const range = rangeOf(a, info);
      if (!range) continue;
      const boxes = Array.from(range.getClientRects())
        .filter((r) => r.width > 1 && r.height > 1)
        .map((r) => ({ x: r.left + sx, y: r.top + sy, w: r.width, h: r.height }));
      if (boxes.length === 0) continue;
      for (const r of helpers.mergeLineRects(boxes, 8)) {
        const el = document.createElement("div");
        el.className = "agent-hl-mark";
        const s = el.style;
        s.position = "absolute";
        s.background = "rgba(255, 224, 0, 0.42)";
        s.mixBlendMode = "multiply";
        s.borderRadius = "2px";
        s.pointerEvents = "none";
        s.left = `${r.x}px`;
        s.top = `${r.y}px`;
        s.width = `${r.w}px`;
        s.height = `${r.h}px`;
        frag.appendChild(el);
        nextHits.push({ id: a.id, ...r });
      }
    }
    layerEl.replaceChildren(frag);
    hitRects = nextHits;
  }

  function schedulePaint(delay: number): void {
    if (paintTimer) clearTimeout(paintTimer);
    paintTimer = setTimeout(() => {
      paintTimer = null;
      paint();
    }, delay);
  }

  function emit(): void {
    parent.postMessage({ [helpers.flag]: helpers.token, highlights: items }, "*");
  }

  function remove(id: string): void {
    items = items.filter((a) => a.id !== id);
    paint();
    emit();
  }

  function hitAt(clientX: number, clientY: number): string | null {
    const x = clientX + window.scrollX;
    const y = clientY + window.scrollY;
    for (const r of hitRects) {
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r.id;
    }
    return null;
  }

  /** The live selection of the page, when it covers text of the document. */
  function selectionRange(): Range | null {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    return document.body.contains(range.commonAncestorContainer) ? range : null;
  }

  function createFromSelection(range: Range): void {
    const info = collect();
    const start0 = offsetOfPoint(info.entries, range.startContainer, range.startOffset);
    const end0 = offsetOfPoint(info.entries, range.endContainer, range.endOffset);
    if (start0 === null || end0 === null || end0 <= start0) return;
    let start = start0;
    let end = end0;
    while (start < end && /\s/.test(info.text.charAt(start))) start += 1;
    while (end > start && /\s/.test(info.text.charAt(end - 1))) end -= 1;
    if (end <= start) return;
    if (end - start > MAX_QUOTE) end = start + MAX_QUOTE;
    const quote = info.text.slice(start, end);
    if (items.some((a) => a.offset === start && a.quote === quote)) return;
    items.push({
      id: newId(),
      quote,
      prefix: info.text.slice(Math.max(0, start - CONTEXT), start),
      suffix: info.text.slice(end, end + CONTEXT),
      offset: start,
      createdAt: Date.now(),
    });
    paint();
    emit();
  }

  function applyCursorSheet(): void {
    if (cursorSheet) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (sheet) => sheet !== cursorSheet,
      );
      cursorSheet = null;
    }
    document.documentElement.style.removeProperty("cursor");
    if (!mode) return;
    // Same trick as the study column's web annotations: borrow an id's weight
    // so a page-authored `cursor: pointer` cannot override the tool's I-beam.
    const guard = ":not(#bnote-cursor):not(#bnote-cursor)";
    const value = `url("${helpers.cursorHighlight}") 12 12, text`;
    const css = [
      `html${guard} { cursor: ${value} !important; }`,
      `html${guard} * { cursor: inherit !important; }`,
    ].join("\n");
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      cursorSheet = sheet;
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch {
      // Old WebKit has no constructable style sheet: fall back to an inline
      // cursor on <html> (a cursor the page writes itself in a descendant
      // still overrides it, but most of the page keeps the tool's cursor).
      document.documentElement.style.setProperty("cursor", value, "important");
    }
  }

  function setMode(value: unknown): void {
    const next = value === "highlight" || value === true ? "highlight" : null;
    if (mode === next) return;
    mode = next;
    applyCursorSheet();
    if (mode) {
      observer = new MutationObserver(() => {
        if (items.length > 0) schedulePaint(300);
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } else if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function setItems(value: unknown): void {
    items = normalize(value);
    paint();
  }

  window.addEventListener("mouseup", (event: MouseEvent) => {
    if (!mode) return;
    const x = event.clientX;
    const y = event.clientY;
    const el = event.target instanceof Element ? event.target : null;
    // A click on a control with no selection is the page's own: only the
    // selection gesture and the highlight hits belong to the tool.
    if (el?.closest("a,button,[role='button']") && !selectionRange() && !hitAt(x, y)) return;
    setTimeout(() => {
      if (!mode) return;
      const range = selectionRange();
      if (range) {
        createFromSelection(range);
        window.getSelection()?.removeAllRanges();
        suppressClickUntil = Date.now() + 500;
        return;
      }
      const hit = hitAt(x, y);
      if (hit) {
        remove(hit);
        suppressClickUntil = Date.now() + 500;
      }
    }, 0);
  });

  window.addEventListener(
    "click",
    (event: MouseEvent) => {
      if (Date.now() > suppressClickUntil) return;
      const el = event.target instanceof Element ? event.target : null;
      if (el?.closest("a[href],button,[role='button']")) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== parent) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const record = data as Record<string, unknown>;
    if (record[helpers.flag] !== helpers.token) return;
    if (Array.isArray(record.highlights)) setItems(record.highlights);
    if ("mode" in record) setMode(record.mode);
  });

  window.addEventListener("resize", () => paint(), { passive: true });
}
