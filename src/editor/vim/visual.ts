import { EditorView } from "@codemirror/view";
import { ViewPlugin, Decoration } from "@codemirror/view";
import { DecorationSet, ViewUpdate } from "@codemirror/view";
import { EditorState, Extension } from "@codemirror/state";
import { RangeSetBuilder } from "@codemirror/state";
import { Range } from "@codemirror/state";
import { vimStateOf, vimDrawsBlockCursor } from "./selection";

const visualLineDeco = Decoration.line({ class: "cm-vimVisualLine" });
/* The line band of charwise/blockwise is only the hint color "these lines are
   involved": the exact-range layer already uses the selection's own color,
   and the same color in both places blurs the selected range into one patch. */
const visualLineHintDeco = Decoration.line({ class: "cm-vimVisualLineHint" });
const visualRangeDeco = Decoration.mark({ class: "cm-vimVisualRange" });

/** The class put on .cm-editor while the paint layer owns the selection (CSS
 *  turns CM's selection rectangle off by it). */
const OWN_PAINT_CLASS = "cm-vimSelPaint";

interface Pos {
  line: number;
  ch: number;
}

export interface VisualDoc {
  length: number;
  lines: number;
  sliceString(from: number, to?: number): string;
  line(n: number): { from: number; to: number; text: string };
  lineAt(pos: number): { from: number; to: number; number: number };
}

export interface VisualVimState {
  visualMode?: boolean;
  visualLine?: boolean;
  visualBlock?: boolean;
  sel?: { anchor?: Pos; head?: Pos };
}

/** Pure body of the highlighted-line set in visual mode: the vim engine's sel
 *  (CodeMirror 5 style, 0-based line/ch) wins — linewise visual often keeps the
 *  CM selection empty; the CM selection is the fallback only when the engine
 *  keeps no sel. Exported for the gate that locks the geometry (forward /
 *  backward / linewise / empty selection). */
export function visualLineNumbers(
  doc: VisualDoc,
  vimState: VisualVimState | null,
  ranges: readonly { from: number; to: number; empty?: boolean }[],
): number[] {
  if (!vimState?.visualMode) return [];
  const lines = new Set<number>();
  const sel = vimState.sel;
  if (sel?.anchor != null && sel?.head != null) {
    const aLine = Math.min(sel.anchor.line, sel.head.line) + 1;
    const bLine = Math.max(sel.anchor.line, sel.head.line) + 1;
    const endLine = doc.lines;
    const from = Math.max(1, Math.min(aLine, endLine));
    const to = Math.max(1, Math.min(bLine, endLine));
    const hasExtent = sel.anchor.line !== sel.head.line || sel.anchor.ch !== sel.head.ch;
    if (!hasExtent && !vimState.visualLine) {
      // Charwise visual with a collapsed range: nothing visible yet.
      return [];
    }
    for (let n = from; n <= to; n++) lines.add(n);
  } else {
    for (const range of ranges) {
      if (range.empty) continue;
      // A selection ending at a line start really ends on the previous line.
      let to = range.to;
      if (to > range.from && to === doc.lineAt(to).from) to -= 1;
      for (let n = doc.lineAt(range.from).number; n <= doc.lineAt(to).number; n++) {
        lines.add(n);
      }
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/** Pure body of the "exact range" in visual mode (document offsets),
 *  complementary to the line band:
 *  - linewise: the whole line is expressed by the line band, so this returns
 *    empty (another character-colored layer would just deepen the same color);
 *  - blockwise: the engine syncs only the segment the caret is in into the CM
 *    selection, so the block shape must be sliced per line from the
 *    anchor/head column interval (lines whose columns run past the end are
 *    clamped to the line end — that is how vim's block selection behaves);
 *  - charwise: the selection the engine synced into CM is used as is (the
 *    engine guarantees the head character is included).
 *  Only used for painting: the geometry comes from document coordinates and
 *  never goes through coordsAtPos, so block-level widget boundaries cannot
 *  distort it. Exported for the gate that locks the geometry. */
export function visualRangeSpans(
  doc: VisualDoc,
  vimState: VisualVimState | null,
  ranges: readonly { from: number; to: number; empty?: boolean }[],
): { from: number; to: number }[] {
  if (!vimState?.visualMode) return [];
  const sel = vimState.sel;
  if (vimState.visualLine) return [];
  const out: { from: number; to: number }[] = [];
  if (vimState.visualBlock && sel?.anchor != null && sel?.head != null) {
    const a = sel.anchor;
    const h = sel.head;
    const first = Math.max(1, Math.min(a.line, h.line) + 1);
    const last = Math.min(doc.lines, Math.max(a.line, h.line) + 1);
    const startCh = Math.min(a.ch, h.ch);
    const endCh = Math.max(a.ch, h.ch) + 1; // vim's selection includes the head character
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      const width = line.to - line.from;
      const from = line.from + Math.min(startCh, width);
      const to = line.from + Math.min(endCh, width);
      if (to > from) out.push({ from, to });
    }
    return out;
  }
  for (const range of ranges) {
    if (!range.empty && range.to > range.from) out.push({ from: range.from, to: range.to });
  }
  return out;
}

/** All decorations to paint for the visual selection: line band + exact
 *  range. An empty set means there is currently no painter (a collapsed
 *  selection right after pressing v), and exclusive painting is released
 *  accordingly. Exported for the gate that locks the geometry and the
 *  painting ownership. */
export function visualSelectionDecos(
  doc: VisualDoc,
  vimState: VisualVimState | null,
  ranges: readonly { from: number; to: number; empty?: boolean }[],
): DecorationSet {
  if (!vimState?.visualMode) return Decoration.set([]);
  const lines = visualLineNumbers(doc, vimState, ranges);
  const spans = visualRangeSpans(doc, vimState, ranges);
  // For linewise the line band is the selection itself (the selection's own
  // color); for charwise/blockwise the exact-range layer sits on top of it, so
  // the line band falls back to the hint color.
  const lineDeco = vimState.visualLine ? visualLineDeco : visualLineHintDeco;
  if (spans.length === 0) {
    // The line band is ordered by itself: use the O(n) builder (rebuilt on every keystroke of a large linewise selection).
    const builder = new RangeSetBuilder<Decoration>();
    for (const n of lines) {
      const line = doc.line(n);
      builder.add(line.from, line.from, lineDeco);
    }
    return builder.finish();
  }
  const decos: Range<Decoration>[] = [];
  for (const n of lines) decos.push(lineDeco.range(doc.line(n).from));
  for (const span of spans) decos.push(visualRangeDeco.range(span.from, span.to));
  return Decoration.set(decos, true);
}

/* ---- visual-mode selection paint: the decoration layer is the ONLY painter
   while vim visual mode is on.
   The geometry of CM's own selection (the .cm-selectionBackground rectangle
   plus the browser's native ::selection) is derived from coordinates, and two
   parts of it can never line up: the horizontal boundary comes from the
   padding of .cm-line (this app puts its padding on .cm-content, so the
   rectangle is wider than the line box and presses on the left over the quote
   bar), and the vertical end is taken from coordsAtPos(to, -2) (right next to
   a block-level widget — a formula block, a formula preview — the coordinate
   falls inside the widget and grows a narrow gray band that spans rows and
   is hundreds of pixels tall). The decoration geometry comes from the DOM line
   boxes and the document coordinates, neither path distorts, so the visual
   selection is painted only by this layer:
   - cm-vimVisualLine / cm-vimVisualLineHint: the line band (for linewise the
     line band is the selection itself; for charwise/blockwise the line band
     is only the hint color "these lines are involved");
   - cm-vimVisualRange: the exact range (the character interval for charwise,
     the per-line block for blockwise).
   The CM rectangle is made transparent under cm-vimSelPaint (see editor.css).
   ---- */
export function vimVisualHighlight(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private lastVisual: boolean;
      private ownsPaint = false;
      private view: EditorView;

      constructor(view: EditorView) {
        this.view = view;
        this.lastVisual = !!vimStateOf(view)?.visualMode;
        this.decorations = this.build(view);
        this.syncOwnership();
      }

      update(u: ViewUpdate) {
        const visual = !!vimStateOf(u.view)?.visualMode;
        if (u.docChanged || u.selectionSet || u.viewportChanged || visual !== this.lastVisual) {
          this.lastVisual = visual;
          this.decorations = this.build(u.view);
          this.syncOwnership();
        }
      }

      destroy() {
        this.view.dom.classList.remove(OWN_PAINT_CLASS);
      }

      /** Once the decoration layer paints a selection, CM's selection rectangle
       *  must yield — two painters for one state are exactly the source of the
       *  misalignment (see the comment at the top of the file). When there is no
       *  painter, CM must still be free to paint its own rectangle. */
      private syncOwnership() {
        const owns = this.decorations.size > 0;
        if (owns === this.ownsPaint) return;
        this.ownsPaint = owns;
        this.view.dom.classList.toggle(OWN_PAINT_CLASS, owns);
      }

      build(view: EditorView): DecorationSet {
        return visualSelectionDecos(
          view.state.doc,
          vimStateOf(view) as VisualVimState | null,
          view.state.selection.ranges,
        );
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/* ---- Active line shade: an own decoration model that replaces
   highlightActiveLine + the ancestor-class gated CSS.
   The engine toggles the .cm-vimMode class on scrollDOM on Esc/i, and any
   selector that uses it as an ancestor condition makes the invalidation scope
   cover the whole viewport subtree (every row and its KaTeX/markdown subtree
   has to re-check the rules). The shade becomes a single line decoration:
   its visibility follows vimDrawsBlockCursor directly (the same criterion the
   engine uses to put cm-vimMode on the scroller for the normal/visual/replace
   block cursor, compared verbatim against updateClass), and insert mode emits
   no decoration. A toggle touches only the caret's row, so the invalidation
   scope shrinks to one row and the wide scope loses one consumer. ---- */

/** Pure construction of the activeLine line decoration: when no block cursor
 *  is painted (insert mode, no engine) it returns an empty set, otherwise it
 *  puts cm-activeLine on the head line of every range (multiple ranges on the
 *  same line are deduplicated). Exported for the gate that locks the
 *  visibility criterion and the decoration geometry. */
export function activeLineDecos(state: EditorState, drawsBlockCursor: boolean): DecorationSet {
  if (!drawsBlockCursor) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    const lineFrom = state.doc.lineAt(r.head).from;
    if (seen.has(lineFrom)) continue;
    seen.add(lineFrom);
    builder.add(lineFrom, lineFrom, activeLineDeco);
  }
  return builder.finish();
}

const activeLineDeco = Decoration.line({ class: "cm-activeLine" });

export function vimActiveLine(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = activeLineDecos(view.state, vimDrawsBlockCursor(view));
      }

      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet || u.viewportChanged) {
          this.decorations = activeLineDecos(u.view.state, vimDrawsBlockCursor(u.view));
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}
