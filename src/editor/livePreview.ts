import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { StateField, Transaction } from "@codemirror/state";
import type { EditorState, Extension, Range } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef, Tree } from "@lezer/common";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { mathBodySpan, mathRegions } from "./context";
import { calloutRegions } from "./callout";
import { setDocPath } from "./docPath";
import { DONE_STAMP_RE, todayStamp } from "@/lib/todoStamp";
import {
  CalloutEdgeWidget,
  CalloutTitleWidget,
  HiddenLineWidget,
  HrWidget,
  MathPreviewWidget,
  MathWidget,
} from "./widgets";
import { perfEnd, perfFields, perfStart } from "@/perf/trace";
import { buildInlineDecorations } from "./livePreviewInline";
export { buildInlineDecorations } from "./livePreviewInline";

/**
 * Obsidian-style live preview: everything in the viewport is rendered
 * (headings, emphasis, code fences, math, links…) except the line the cursor
 * is on — and whole math/code blocks while the cursor is inside them, which
 * stay as raw source for editing.
 *
 * Performance design (cursor moves must never cascade):
 * - Block replace decorations can only come from a state field, so the field
 *   computes them ITSELF from each transaction (doc + selection) — no
 *   plugin→effect→dispatch round trip, which used to cost two extra full
 *   update cycles whenever a math block expanded or collapsed.
 * - Keyboard motions can never land past a display-math block: the per-view
 *   motion clamp (motionClamp.ts, installed in setup.ts) stops the caret at
 *   the block's near edge inside the motion transaction itself, so the field
 *   sees the final selection and expands the block in the same frame.
 * - The inline plugin skips its rebuild when a selection-only change cannot
 *   alter any decoration (same covered lines, no toggle-able syntax there).
 */

export interface Interval {
  from: number;
  to: number;
}

export interface WikiLinkEntry extends Interval {
  target: string;
}

/** Clickable rendered wikilinks of the last build, per view. */
export const wikiLinksPerView = new WeakMap<object, WikiLinkEntry[]>();

export interface LivePreviewHooks {
  openWikiLink?: (target: string) => void;
  openExternalUrl?: (url: string) => void;
  /** Click the preview image of a drawing embed: open that .excalidraw file in the canvas. */
  openDrawing?: (path: string) => void;
  /** Live-rendered preview below a math region while the cursor edits it. */
  mathPreview?: boolean;
}

export const hooks: LivePreviewHooks = {};

export function configureLivePreview(h: LivePreviewHooks) {
  Object.assign(hooks, h);
}

export function overlaps(a: Interval, b: Interval) {
  return a.from < b.to && a.to > b.from;
}

/**
 * Rendering of these tokens toggles with exact cursor position INSIDE a line
 * (emphasis/inline-code marks collapse to raw source, inline math swaps to a
 * widget, links/escapes change). A cursor move that stays on lines without
 * any of them cannot change a single decoration.
 */
const INLINE_TRIGGER_RE = /[*_~`$[\]\\:<>]/;

/** The width of the "marker slot" at the start of a line: indent + list marker
 *  + the whitespace after it + an optional task bracket and its whitespace.
 *  Non-marker shapes (including a line starting with inline emphasis such as
 *  `*emphasis*` — the marker must be followed by whitespace or the line end)
 *  return null. A caret crossing this slot flips the marker's activity rule
 *  (source ⇄ widget), so the slot boundary is aligned with the active()
 *  decision of each rendering branch (the touching point counts as active,
 *  hence the <= comparison). */
function markerSlotEnd(text: string): number | null {
  let i = 0;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  const rest = text.slice(i);
  let markerLen: number;
  if (rest[0] === "-" || rest[0] === "*" || rest[0] === "+") {
    markerLen = 1;
  } else {
    const ordered = /^\d{1,9}[.)]/.exec(rest);
    if (!ordered) return null;
    markerLen = ordered[0].length;
  }
  let j = i + markerLen;
  if (j >= text.length) return j; // the line ends with the marker (a bare "-")
  if (text[j] !== " " && text[j] !== "\t") return null;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
  const task = /^\[[ xX]\]/.exec(text.slice(j));
  if (task) {
    j += task[0].length;
    while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
  }
  return j;
}

/** False when a selection-only change provably leaves every decoration as it
 *  was — letting plain-text cursor moves (vim h/j/k/l, arrows) skip rebuilds.
 *  Exported so the perf gate can lock the fast path: a pure same-line move
 *  outside the marker slot must return false. */
export function selectionAffectsDecos(oldState: EditorState, newState: EditorState): boolean {
  const oldRanges = oldState.selection.ranges;
  const newRanges = newState.selection.ranges;
  if (oldRanges.length !== newRanges.length) return true;
  const doc = newState.doc;
  for (let i = 0; i < newRanges.length; i++) {
    const o = oldRanges[i];
    const n = newRanges[i];
    if (
      doc.lineAt(o.from).number !== doc.lineAt(n.from).number ||
      doc.lineAt(o.to).number !== doc.lineAt(n.to).number
    ) {
      return true;
    }
  }
  for (const r of newRanges) {
    const fromLine = doc.lineAt(r.from).number;
    const toLine = doc.lineAt(r.to).number;
    for (let n = fromLine; n <= toLine; n++) {
      if (INLINE_TRIGGER_RE.test(doc.line(n).text)) return true;
    }
  }
  // A same-line move across the "marker slot": whether the marker renders as
  // a widget or as editable source depends on the caret position within the
  // line — vim's same-line moves such as 0/$/A used to leave a bare `-` / a
  // bare `[ ]` permanently on screen (a rendering regression).
  for (let i = 0; i < newRanges.length; i++) {
    const o = oldRanges[i];
    const n = newRanges[i];
    if (o.from === n.from && o.to === n.to) continue;
    const line = doc.lineAt(n.from);
    const slotEnd = markerSlotEnd(line.text);
    if (slotEnd === null) continue;
    // Empty item: every caret position of the line is inside the slot, so the
    // boundary crossing below never fires while the marker still flips
    // between source and widget (line start vs item start).
    if (slotEnd >= line.to - line.from) return true;
    const base = line.from;
    if (o.from - base <= slotEnd !== n.from - base <= slotEnd) return true;
  }
  return false;
}

// --------------------------------------------------------------------------
// Block decorations — computed inside the state field (no dispatch round trip)
// --------------------------------------------------------------------------

interface BlockStatics {
  /** Fence lines (open/close) with their parent block's range: a fence line is
   *  hidden only while the cursor is outside the whole block — inside, the
   *  block shows as editable source (same rule as math blocks). */
  fences: { line: Interval; block: Interval }[];
  codeRanges: Interval[];
  inlineCodeRanges: Interval[];
  hrs: Interval[];
}

function collectBlockStatics(state: EditorState): BlockStatics {
  const fences: { line: Interval; block: Interval }[] = [];
  const codeRanges: Interval[] = [];
  const inlineCodeRanges: Interval[] = [];
  const hrs: Interval[] = [];
  const doc = state.doc;
  syntaxTree(state).iterate({
    from: 0,
    to: doc.length,
    enter: (nodeRef: SyntaxNodeRef) => {
      switch (nodeRef.name) {
        case "FencedCode": {
          codeRanges.push({ from: nodeRef.from, to: nodeRef.to });
          const block = { from: nodeRef.from, to: nodeRef.to };
          for (let child = nodeRef.node.firstChild; child; child = child.nextSibling) {
            if (child.name === "CodeMark") {
              const line = doc.lineAt(child.from);
              fences.push({ line: { from: line.from, to: line.to }, block });
            }
          }
          return false;
        }
        case "IndentedCode":
        case "CodeBlock":
          codeRanges.push({ from: nodeRef.from, to: nodeRef.to });
          return false;
        case "InlineCode":
          inlineCodeRanges.push({ from: nodeRef.from, to: nodeRef.to });
          return false;
        case "HorizontalRule":
          hrs.push({ from: nodeRef.from, to: nodeRef.to });
          return false;
        default:
          return true;
      }
    },
  });
  return { fences, codeRanges, inlineCodeRanges, hrs };
}

/**
 * Whether a transaction can change the block statics. Only the characters that
 * build/destroy a tree-level block construct qualify: fences
 * (backtick/tilde), HR markers (-, *, _), and any edit at a line start
 * (list/indent forms). Callout titles and edges are **not** derived here —
 * they come straight from `calloutRegions(state)` in buildBlockDecos, so a
 * title edit can never leave a stale widget behind. Any other insertion or
 * deletion (ordinary prose, code content, commands inside a formula) shifts
 * the static ranges and is mapped instead of re-walking the whole syntax tree
 * on every keystroke.
 */
function mayAffectBlockStatics(tr: Transaction): boolean {
  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;
  let affected = false;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (affected) return;
    const removed = oldDoc.sliceString(fromA, toA);
    const inserted = newDoc.sliceString(fromB, toB);
    if (/[`~*_\-\n]/.test(removed) || /[`~*_\-\n]/.test(inserted)) {
      affected = true;
      return;
    }
    if (oldDoc.lineAt(fromA).from === fromA || newDoc.lineAt(fromB).from === fromB) {
      affected = true;
    }
  });
  return affected;
}

function mapInterval(interval: Interval, tr: Transaction): Interval {
  const from = tr.changes.mapPos(interval.from, 1);
  const to = tr.changes.mapPos(interval.to, -1);
  return from === interval.from && to === interval.to ? interval : { from, to };
}

/** Maps the block statics through an ordinary edit; block boundaries only
 *  move when text before them is inserted or removed. */
function mapBlockStatics(statics: BlockStatics, tr: Transaction): BlockStatics {
  return {
    fences: statics.fences.map((f) => ({
      line: mapInterval(f.line, tr),
      block: mapInterval(f.block, tr),
    })),
    codeRanges: statics.codeRanges.map((r) => mapInterval(r, tr)),
    inlineCodeRanges: statics.inlineCodeRanges.map((r) => mapInterval(r, tr)),
    hrs: statics.hrs.map((r) => mapInterval(r, tr)),
  };
}

function buildBlockDecos(
  state: EditorState,
  statics: BlockStatics,
  ranges: readonly { from: number; to: number }[],
): { decos: DecorationSet; sig: string } {
  const doc = state.doc;
  const maths = mathRegions(state);
  const callouts = calloutRegions(state);
  const out: Range<Decoration>[] = [];
  const sig: string[] = [];
  const active = (from: number, to: number) => ranges.some((r) => r.from <= to && r.to >= from);
  // The nesting depth of the callout containing pos, -1 = not inside any block.
  // The line elements of block members replaced across lines (math blocks /
  // HR) are moved out of the DOM, so the block surface is carried by the
  // widget itself (see widgets.ts).
  const calloutDepthAt = (pos: number): number => {
    for (const c of callouts) if (pos >= c.from && pos <= c.to) return c.depth;
    return -1;
  };

  const exclude = [...statics.codeRanges, ...statics.inlineCodeRanges];
  const excluded = (from: number, to: number) => exclude.some((r) => from < r.to && to > r.from);

  for (const f of statics.fences) {
    // Block-level decision (the same rule as for math blocks): while the
    // cursor is on any line of the block, both fence lines stay editable
    // source; only when the cursor leaves the whole block are the fences
    // hidden and the rendered state entered.
    if (!active(f.block.from, f.block.to)) {
      out.push(
        Decoration.replace({ widget: new HiddenLineWidget(), block: true }).range(
          f.line.from,
          f.line.to,
        ),
      );
      sig.push(`f${f.line.from}`);
    }
  }
  for (const c of callouts) {
    const edges: { kind: "open" | "close"; title: string; line: number }[] = [
      { kind: "open", title: c.title, line: c.openLine },
    ];
    if (c.closed) edges.push({ kind: "close", title: "", line: c.closeLine });
    for (const e of edges) {
      const line = doc.line(e.line);
      // The same block-level rule as for fences: while the cursor is inside the
      // callout (boundary lines included) the `:::` source stays editable, and
      // only leaving the whole block hides it. The rendered state is provided
      // by the widget's own top/bottom caps (a whole-line block replace moves
      // the line element out of the DOM where line decorations cannot reach
      // it) — with a title the title is rendered at heading-3 font size,
      // otherwise the cap has no text at all.
      if (active(c.from, c.to)) continue;
      if (e.kind === "open" && e.title) {
        out.push(
          Decoration.replace({
            widget: new CalloutTitleWidget(e.title, line.from, c.depth),
            block: true,
          }).range(line.from, line.to),
        );
        sig.push(`co${line.from}:${e.title}`);
      } else {
        out.push(
          Decoration.replace({
            widget: new CalloutEdgeWidget(e.kind === "open", line.from, c.depth),
            block: true,
          }).range(line.from, line.to),
        );
        sig.push(`ce${line.from}`);
      }
    }
  }
  for (const hr of statics.hrs) {
    if (!active(hr.from, hr.to)) {
      out.push(
        Decoration.replace({
          widget: new HrWidget(calloutDepthAt(hr.from)),
          block: true,
        }).range(hr.from, hr.to),
      );
      sig.push(`h${hr.from}`);
    }
  }
  for (const region of maths) {
    if (!region.display) continue;
    if (excluded(region.from, region.to)) continue;

    if (active(region.from, region.to)) {
      // Editing this formula: live-rendered preview right below the source.
      // Empty content has nothing to preview, so it takes no space — inserting
      // a math block would otherwise leave a blank stretch right below it.
      if (hooks.mathPreview !== false && region.content.trim()) {
        const anchorLine = doc.lineAt(Math.max(region.from, region.to - 1));
        // Anchor at the **end of the line** of this block's closing line (the
        // end of the region's last line, doc.length at the end of the
        // document). Anchoring at the start of the next line has two problems
        // (measured in the browser, @codemirror/view 6.43):
        //   1. If the next line is another display math block, its whole-block
        //      replace starts exactly at the line start, and a block widget
        //      inside the replaced range is dropped by CM — a directly
        //      adjacent second math block makes the preview vanish for no
        //      reason (the "the live rendering disappeared" the user reported
        //      on 2026-10-31);
        //   2. A block widget that owns the start of the next line adds an
        //      empty cm-line to the DOM (a 7-line document renders 8 line
        //      boxes), so ~24px appear out of nowhere between the preview
        //      and the text below.
        // The line-end anchor lets the preview follow this block, independent
        // of its neighbours.
        const anchor = anchorLine.to;
        out.push(
          Decoration.widget({
            widget: new MathPreviewWidget(region.content, true, calloutDepthAt(region.from)),
            block: true,
            // The preview comes **after** the source: when the region reaches
            // the end of the document the anchor is where the caret sits, and
            // side<0 would draw the caret below the preview (which looks like
            // "it jumped to the next line").
            side: 1,
          }).range(anchor),
        );
        sig.push(`p${region.from}:${region.content}`);
      }
      continue;
    }

    const openLine = doc.lineAt(region.from);
    const closeLine = doc.lineAt(Math.max(region.from, region.to - 1));
    if (openLine.number === closeLine.number) continue; // single-line: inline path
    out.push(
      Decoration.replace({
        widget: new MathWidget(region.content, true, region.from, calloutDepthAt(region.from)),
        block: true,
      }).range(openLine.from, Math.min(closeLine.to, region.to)),
    );
    sig.push(`m${region.from}:${region.content}`);
  }
  return { decos: Decoration.set(out, true), sig: sig.join("|") };
}

interface BlockFieldValue {
  statics: BlockStatics;
  decos: DecorationSet;
  /** Signature of `decos`; equal signature ⇒ identical decoration set. */
  sig: string;
  /** The syntaxTree reference: the decorations depend on the syntax tree, and
   *  the tree is parsed in the background (the first frame after a file switch
   *  sees an empty tree) — once the tree advances, they must be rebuilt. */
  tree: Tree;
}

const STATICS_FIELDS = perfFields("docLines", "mode");
const BLOCK_DECOS_FIELDS = perfFields("docLines");

function makeBlockValue(
  state: EditorState,
  prev: BlockFieldValue | null,
  tr: Transaction | null,
  tree: Tree,
): BlockFieldValue {
  const docChanged = !!tr && tr.docChanged;
  const staticsStart = perfStart();
  let statics: BlockStatics;
  let mode: "collect" | "map" | "reuse";
  if (!prev || (!docChanged && tree !== prev.tree)) {
    statics = collectBlockStatics(state);
    mode = "collect";
  } else if (!docChanged) {
    statics = prev.statics;
    mode = "reuse";
  } else if (mayAffectBlockStatics(tr)) {
    statics = collectBlockStatics(state);
    mode = "collect";
  } else {
    statics = mapBlockStatics(prev.statics, tr);
    mode = "map";
  }
  perfEnd(staticsStart, "livePreview.statics", STATICS_FIELDS, state.doc.lines, mode);

  const decoStart = perfStart();
  const { decos, sig } = buildBlockDecos(state, statics, state.selection.ranges);
  perfEnd(decoStart, "livePreview.blockDecos", BLOCK_DECOS_FIELDS, state.doc.lines);
  if (prev && !docChanged && sig === prev.sig) {
    // The decorations did not change: keep the original DecorationSet but
    // record the new tree, so that every later tree advance does not trigger
    // a recompute.
    return tree === prev.tree ? prev : { ...prev, tree };
  }
  return { statics, decos, sig, tree };
}

/** Holds the block replace decorations (hidden fences, display math, rules);
 *  CM6 only accepts block decorations from a state field. */
export const blockDecorationsField = StateField.define<BlockFieldValue>({
  create: (state) => makeBlockValue(state, null, null, syntaxTree(state)),
  update(value, tr) {
    const tree = syntaxTree(tr.state);
    const treeChanged = tree !== value.tree;
    if (!tr.docChanged && !tr.selection && !treeChanged) return value;
    if (treeChanged && !tr.docChanged && !tr.selection) {
      // The background parse advances in slices and the intermediate slices
      // dispatch updates too: only the completed one counts, so that a large
      // document is not fully recomputed for every slice while it parses.
      if (!syntaxTreeAvailable(tr.state, tr.state.doc.length)) return value;
      return makeBlockValue(tr.state, value, tr, tree);
    }
    if (!tr.docChanged && !selectionAffectsDecos(tr.startState, tr.state)) return value;
    return makeBlockValue(tr.state, value, tr, tree);
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decos),
});

// --------------------------------------------------------------------------
// Inline decorations (viewport-scoped plugin)
// --------------------------------------------------------------------------

export interface DecorationSink {
  inline: Range<Decoration>[];
}

/** The only view surface the package needs: building decorations reads only
 *  the state and the viewport ranges. Tests use it to build a DOM-less fake
 *  view and lock geometric models such as the "marker token activity rule". */
export interface DecorationBuildView {
  state: EditorState;
  visibleRanges: readonly { from: number; to: number }[];
}

/** Viewport-scoped inline decorations (italic, list markers, inline math,
 *  wikilink...). Exported so tests can lock the token activity rules on a
 *  DOM-less fake view. */
export const INLINE_FIELDS = perfFields("docLines", "visibleRanges", "decos");

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    inline: DecorationSet = Decoration.none;
    /** The syntax tree used for the last decoration build; once the background
     *  parse advances (dispatched by Language.setState) the decorations are
     *  rebuilt from it — otherwise a freshly loaded file would not render
     *  until the caret moved. */
    tree: Tree;

    constructor(view: EditorView) {
      this.tree = syntaxTree(view.state);
      this.inline = buildInlineDecorations(view);
    }

    update(u: ViewUpdate) {
      const tree = syntaxTree(u.view.state);
      const treeChanged = tree !== this.tree;
      // Switching files must rebuild (the base for relative image paths
      // changes with them): docPath is an effect transaction that changes
      // neither the document nor the caret, so without a special case not a
      // single decoration would update.
      const pathChanged = u.transactions.some((t) => t.effects.some((e) => e.is(setDocPath)));
      if (!u.docChanged && !u.viewportChanged && !u.selectionSet && !treeChanged && !pathChanged)
        return;
      if (!u.docChanged && !u.viewportChanged && !treeChanged && !pathChanged) {
        if (!selectionAffectsDecos(u.startState, u.view.state)) {
          return; // cursor moved within plain text — nothing can change
        }
      }
      this.inline = buildInlineDecorations(u.view);
      this.tree = tree;
    }
  },
  {
    decorations: (v) => v.inline,
  },
);

const linkHandlers = EditorView.domEventHandlers({
  mousedown(event, view) {
    const target = event.target as HTMLElement | null;
    if (!target) return false;

    // The rendered boundary of a callout (title / cap): clicking it goes
    // back to its source line — the caret lands at the start of the opening
    // marker line and the boundary then reveals its source (the same
    // interaction as clicking a rendered math block to return to the source).
    const calloutEdge = target.closest?.(".cw-callout-title, .cw-callout-edge") as
      (HTMLElement & { dataset: { calloutFrom?: string } }) | null;
    if (calloutEdge?.dataset?.calloutFrom) {
      event.preventDefault();
      view.dispatch({ selection: { anchor: Number(calloutEdge.dataset.calloutFrom) } });
      return true;
    }

    // A rendered inline formula: clicking it means entering the body. The
    // boundary positions (from/to) no longer expand the source (see
    // selectionInMathBody), so clicking there would land outside the formula
    // and look like the click missed. The landing point is the body start or
    // end depending on the horizontal position, matching the "edit where you
    // click" intuition.
    const mathInline = target.closest?.(".cw-math-inline") as HTMLElement | null;
    if (mathInline?.dataset?.mathFrom) {
      const region = mathRegions(view.state).find(
        (r) => r.from === Number(mathInline.dataset.mathFrom),
      );
      if (region) {
        const body = mathBodySpan(region);
        const rect = mathInline.getBoundingClientRect();
        const anchor = event.clientX < rect.left + rect.width / 2 ? body.from : body.to;
        event.preventDefault();
        view.dispatch({ selection: { anchor } });
        return true;
      }
    }

    // Rendered display-math block: reopen the raw source at the clicked line.
    const mathBlock = target.closest?.(".cw-math-block") as HTMLElement | null;
    if (mathBlock?.dataset?.mathFrom) {
      const region = mathRegions(view.state).find(
        (r) => r.from === Number(mathBlock.dataset.mathFrom),
      );
      if (region) {
        const doc = view.state.doc;
        const openNo = doc.lineAt(region.from).number;
        const closeNo = doc.lineAt(region.to).number;
        const rect = mathBlock.getBoundingClientRect();
        const total = closeNo - openNo + 1;
        const frac = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0;
        const line = doc.line(openNo + Math.min(total - 1, Math.max(0, Math.floor(frac * total))));
        const mapped = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
        const anchor = Math.min(line.to, Math.max(line.from, mapped ?? line.from));
        event.preventDefault();
        view.dispatch({ selection: { anchor } });
        return true;
      }
    }

    // Task checkbox: toggle [ ] <-> [x], keeping the ✅ date stamp in step
    // with the toggleTodo cycle (done = checked + stamp).
    const task = target.closest?.(".md-task");
    if (task) {
      let pos: number;
      try {
        pos = view.posAtDOM(task, 0);
      } catch {
        return false;
      }
      const line = view.state.doc.lineAt(pos);
      const m = /^(\s*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\](.*)$/.exec(line.text);
      if (m) {
        const markFrom = line.from + m[1].length;
        const stamp = DONE_STAMP_RE.exec(m[3]);
        const textEnd = markFrom + 3 + (stamp ? stamp.index : m[3].length);
        event.preventDefault();
        const changes: { from: number; to?: number; insert: string }[] = [
          { from: markFrom + 1, to: markFrom + 2, insert: m[2] === " " ? "x" : " " },
        ];
        if (m[2] === " ") {
          changes.push({ from: textEnd, to: line.to, insert: ` ✅ ${todayStamp()}` });
        } else if (stamp) {
          changes.push({ from: textEnd, to: line.to, insert: "" });
        }
        view.dispatch({ changes });
        return true;
      }
      return false;
    }

    const isWiki = target.closest?.(".md-wikilink");
    const isLink = target.closest?.(".md-link, .md-url");

    // The preview image of a drawing embed: open the canvas to edit that file
    // (checked before the plain image path).
    const image = target.closest?.(".cw-image") as HTMLElement | null;
    if (image?.dataset?.excalidrawPath && hooks.openDrawing) {
      event.preventDefault();
      hooks.openDrawing(image.dataset.excalidrawPath);
      return true;
    }

    if (!isWiki && !isLink) return false;

    let pos: number;
    try {
      pos = view.posAtDOM(target, 0);
    } catch {
      return false;
    }

    if (isWiki) {
      const entries = wikiLinksPerView.get(view) ?? [];
      const entry = entries.find((e) => pos >= e.from && pos <= e.to);
      if (entry && hooks.openWikiLink) {
        event.preventDefault();
        hooks.openWikiLink(entry.target);
        return true;
      }
      return false;
    }

    // External link: resolve URL from the syntax tree.
    const node = syntaxTree(view.state).resolveInner(pos, -1);
    let link: SyntaxNode | null = node.name === "Link" ? node : node.parent;
    while (link && link.name !== "Link") link = link.parent;
    if (link) {
      for (let child = link.firstChild; child; child = child.nextSibling) {
        if (child.name === "URL") {
          const url = view.state.sliceDoc(child.from, child.to);
          if (hooks.openExternalUrl) {
            event.preventDefault();
            hooks.openExternalUrl(url);
            return true;
          }
        }
      }
    }
    return false;
  },
});

export function livePreviewExtension(): Extension {
  return [blockDecorationsField, livePreviewPlugin, linkHandlers];
}
