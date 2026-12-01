import { syntaxTree } from "@codemirror/language";
import { Decoration, DecorationSet } from "@codemirror/view";
import { mathOwnsEndpoints, mathRegions, selectionInMathBody } from "./context";
import { calloutRegions } from "./callout";
import { collectAnchors } from "./calloutAnchor";
import {
  EscapeCharWidget,
  ListBulletWidget,
  MathInlinePreviewWidget,
  MathWidget,
  TaskCheckboxWidget,
} from "./widgets";
import { perfEnd, perfStart } from "@/perf/trace";
import { decorateImage, decorateLink, decorateWikiLinks } from "./livePreviewMedia";
import {
  INLINE_FIELDS,
  hooks,
  overlaps,
  wikiLinksPerView,
  type DecorationBuildView,
  type DecorationSink,
  type Interval,
  type WikiLinkEntry,
} from "./livePreview";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";

export function buildInlineDecorations(view: DecorationBuildView): DecorationSet {
  const t = perfStart();
  const state = view.state;
  const doc = state.doc;
  const visible = view.visibleRanges;
  const selections = state.selection.ranges;

  const out: DecorationSink = { inline: [] };
  const claimed: Interval[] = []; // replace-decorations must not overlap

  // An empty document exposes no visible ranges: `Math.min()` over an empty
  // array is Infinity and `doc.lineAt(Infinity)` throws (blind test: every
  // empty note crashed the inline decorations). Nothing to decorate anyway.
  if (doc.length === 0 || visible.length === 0) return Decoration.set([]);

  const active = (from: number, to: number) => selections.some((r) => r.from <= to && r.to >= from);

  const activeLine = (lineFrom: number, lineTo: number) => active(lineFrom, lineTo);

  const claim = (from: number, to: number) => {
    for (const c of claimed) if (overlaps({ from, to }, c)) return false;
    claimed.push({ from, to });
    return true;
  };

  // Math regions must be known before the syntax-tree walk: nodes fully
  // inside a formula (\, \; { } * …) are LaTeX, not markdown escapes.
  const maths = mathRegions(state);
  const inAnyMath = (from: number, to: number) => maths.some((r) => from >= r.from && to <= r.to);

  // Ranges where rendering must never kick in (code blocks, inline code).
  const codeRanges: Interval[] = [];
  const inlineCodeRanges: Interval[] = [];

  // Lines the tree already rendered as list items (their ListMark decided the
  // slot); the bare-marker scan below must not decorate them twice.
  const listLines = new Set<number>();

  const inRangeList = (list: Interval[], from: number, to: number) =>
    list.some((r) => from < r.to && to > r.from);

  const visibleFrom = Math.min(...visible.map((v) => v.from));
  const visibleTo = Math.max(...visible.map((v) => v.to));

  syntaxTree(state).iterate({
    from: visibleFrom,
    to: visibleTo,
    enter: (nodeRef: SyntaxNodeRef) => {
      const name = nodeRef.name;

      // Formula content is not markdown — skip all node decoration inside.
      if (inAnyMath(nodeRef.from, nodeRef.to)) return false;

      if (name === "FencedCode") {
        codeRanges.push({ from: nodeRef.from, to: nodeRef.to });
        if (!active(nodeRef.from, nodeRef.to)) {
          decorateFencedCodeLines(doc, nodeRef.node, out);
        }
        return false;
      }
      if (name === "IndentedCode" || name === "CodeBlock") {
        codeRanges.push({ from: nodeRef.from, to: nodeRef.to });
        return false;
      }
      if (name === "InlineCode") {
        inlineCodeRanges.push({ from: nodeRef.from, to: nodeRef.to });
        if (!active(nodeRef.from, nodeRef.to)) {
          decorateInlineCode(nodeRef.node, out, claim);
        }
        return false;
      }
      if (name.startsWith("ATXHeading")) {
        const level = Number(name.slice("ATXHeading".length)) || 1;
        // Line spacing applies whether or not the line is being edited, so
        // the text doesn't jump when the cursor enters/leaves a heading.
        const lineFrom = doc.lineAt(nodeRef.from).from;
        out.inline.push(Decoration.line({ class: `md-hline md-hline-${level}` }).range(lineFrom));
        // Heading colors apply on the active line too; only the hash hiding
        // is lifted there so the raw `#` markers stay editable.
        decorateHeading(doc, nodeRef.node, level, out, claim, activeLine(nodeRef.from, nodeRef.to));
        return false;
      }
      if (name === "Emphasis" || name === "StrongEmphasis") {
        // A node mispaired inside math (see mathOwnsEndpoints): the text
        // styling is filtered centrally by emphasisMarksExtension, so here not
        // even the marker hiding is done.
        if (mathOwnsEndpoints(maths, nodeRef.from, nodeRef.to)) return true;
        if (!active(nodeRef.from, nodeRef.to)) {
          hideEmphasisMarks(nodeRef.node, out, claim);
        }
        return false;
      }
      if (name === "Strikethrough") {
        if (mathOwnsEndpoints(maths, nodeRef.from, nodeRef.to)) return true;
        if (!active(nodeRef.from, nodeRef.to)) {
          hideEmphasisMarks(nodeRef.node, out, claim);
        }
        return false;
      }
      if (name === "Blockquote") {
        decorateBlockquote(doc, nodeRef.node, selections, out);
        return true; // descend for nested quotes and inline content
      }
      if (name === "HorizontalRule") {
        return false; // rendered by the block-decorations field
      }
      if (name === "Escape") {
        if (!activeLine(nodeRef.from, nodeRef.to) && claim(nodeRef.from, nodeRef.to)) {
          const char = doc.sliceString(nodeRef.from + 1, nodeRef.to);
          out.inline.push(
            Decoration.replace({ widget: new EscapeCharWidget(char) }).range(
              nodeRef.from,
              nodeRef.to,
            ),
          );
        }
        return false;
      }
      if (name === "Link") {
        if (
          !mathOwnsEndpoints(maths, nodeRef.from, nodeRef.to) &&
          !active(nodeRef.from, nodeRef.to)
        ) {
          decorateLink(nodeRef.node, out);
        }
        return false;
      }
      if (name === "Image") {
        if (
          !mathOwnsEndpoints(maths, nodeRef.from, nodeRef.to) &&
          !active(nodeRef.from, nodeRef.to)
        ) {
          decorateImage(nodeRef.node, state, out, claim);
        }
        return false;
      }
      if (name === "URL" || name === "Autolink") {
        if (!active(nodeRef.from, nodeRef.to)) {
          out.inline.push(Decoration.mark({ class: "md-link" }).range(nodeRef.from, nodeRef.to));
        }
        return false;
      }
      if (name === "ListMark") {
        const mark = nodeRef.node;
        const markLine = doc.lineAt(mark.from);
        listLines.add(markLine.from);
        decorateItemLine(doc, markLine, mark, listKind(doc, mark), selections, out, claim);
        return false;
      }
      if (name === "TaskMarker") {
        const checked = /^\[[xX]\]/.test(doc.sliceString(nodeRef.from, nodeRef.to));
        // The checkbox element is the whole marker slot (--li-hang of .li-t in
        // editor.css: box + gap), so the item text lands on the wrapped-line
        // indent and a caret at the item start sits where the text will start.
        const to = whitespaceEnd(doc, nodeRef.to);
        if (!activeLine(nodeRef.from, nodeRef.to) && claim(nodeRef.from, to)) {
          out.inline.push(
            Decoration.replace({ widget: new TaskCheckboxWidget(checked) }).range(nodeRef.from, to),
          );
        }
        return false;
      }
      return true;
    },
  });

  // ---- Bare marker lines: an empty item the parser has not accepted yet ----
  // A list item with no content cannot interrupt a paragraph (CommonMark), so
  // a line holding nothing but a marker is read differently depending on what
  // precedes it: after a paragraph the parse is a setext underline (the
  // `- ` cut out by Cmd+; "does not work"), after an ordered item it is the
  // enclosing paragraph's own text, after an indent it is a lazy continuation.
  // In all of those the line would show its source until the first typed
  // character flips the parse into a list — and that flip moves the text start
  // (and any IME composition in progress) sideways under the caret. The rule
  // belongs to the line's own shape, not to a particular tree reading, so the
  // scan below renders the item for every tree state; the real ListMark takes
  // over the same slot later, without a pixel moving. A caret on the marker
  // still flips the line back to editable source.
  const firstScanLine = doc.lineAt(visibleFrom).number;
  const lastScanLine = doc.lineAt(visibleTo).number;
  for (let n = firstScanLine; n <= lastScanLine; n++) {
    const line = doc.line(n);
    if (listLines.has(line.from)) continue;
    const marker = BARE_MARKER_RE.exec(line.text);
    if (!marker) continue;
    if (
      inRangeList(codeRanges, line.from, line.to) ||
      inRangeList(inlineCodeRanges, line.from, line.to) ||
      inAnyMath(line.from, line.to)
    ) {
      continue;
    }
    const markFrom = line.from + marker[1].length;
    const mark = { from: markFrom, to: markFrom + marker[2].length };
    const kind: ListMarkerKind = /^\d/.test(marker[2]) ? "li-o" : "li-b";
    decorateItemLine(doc, line, mark, kind, selections, out, claim);
  }

  // ---- Callout blocks (`:::` containers): background + left rule assembled per line ----
  // Both content lines and boundary lines get the block surface class (the
  // boundary lines show their source when the cursor enters the block, but the
  // surface never breaks); the top/bottom padding and the rounded corners
  // are carried by the opening/closing boundary lines. The line decorations
  // do not depend on the cursor position — a pure cursor move that takes the
  // selectionAffectsDecos fast path rebuilds none of this. Nested regions
  // each paint a layer, and the depth classes d1/d2 shift the inner ones
  // right (see editor.css).
  const callouts = calloutRegions(state);
  for (const c of callouts) {
    if (c.to < visibleFrom || c.from > visibleTo) continue;
    const firstNo = Math.max(c.openLine, doc.lineAt(visibleFrom).number);
    const lastNo = Math.min(c.closeLine, doc.lineAt(visibleTo).number);
    for (let n = firstNo; n <= lastNo; n++) {
      const line = doc.line(n);
      const edge =
        n === c.openLine
          ? " md-callout-open"
          : n === c.closeLine && c.closed
            ? " md-callout-close"
            : "";
      out.inline.push(
        Decoration.line({ class: `md-callout-line d${Math.min(c.depth, 2)}${edge}` }).range(
          line.from,
        ),
      );
    }
  }

  const exclude: Interval[] = [...codeRanges, ...inlineCodeRanges];

  // ---- Callout anchors: body text that is the same run of text as some callout title ----
  // The entry point left in the original text by "insert with selection",
  // rendered as an underline dashed line (in the same color as the block's
  // left rule). The match is plain text equality (whitespace-flexible, see
  // calloutAnchor.ts), independent of the syntax tree, so it is already
  // complete right after a file loads and the tree has not parsed; the range
  // excludes callout regions and code regions (those are not entries).
  for (const a of collectAnchors(doc, callouts, visibleFrom, visibleTo, exclude)) {
    out.inline.push(Decoration.mark({ class: "md-callout-anchor" }).range(a.from, a.to));
  }

  // ---- Math ----
  // Whole display blocks (rendered widget / preview) live in the state field;
  // here only single-line display and inline formulas — rendered when the
  // caret is outside, source + rendering copy while editing.
  for (const region of maths) {
    if (region.to < visibleFrom || region.from > visibleTo) continue;
    if (inRangeList(exclude, region.from, region.to)) continue;

    const singleLine =
      !region.display ||
      doc.lineAt(region.from).number === doc.lineAt(Math.max(region.from, region.to - 1)).number;

    // Inline math is decided by the "body", not by active(): the boundary
    // positions (from/to) lie outside the widget, and after collapsing the
    // source the caret rests right after the rendered result (the natural spot
    // after tabbing out or after typing the closing $). Block-level math still
    // uses active() — the boundary positions of a whole-line widget belong to
    // the block's own line.
    //
    // While editing, source + **a rendered copy right after the closing
    // delimiter**: the copy is an inline box, so the text behind it (including
    // the next formula on the same line, when editing a in `a xxxx b`) is
    // pushed back as a whole and nothing is covered. Block formulas get their
    // preview from the block layer below the source; inline regions have no
    // such layer, so it has to be added here.
    if (selections.some((r) => selectionInMathBody(region, r.from, r.to))) {
      highlightMathSource(doc, region, out);
      if (singleLine && hooks.mathPreview !== false && region.content.trim()) {
        out.inline.push(
          Decoration.widget({
            widget: new MathInlinePreviewWidget(region.content),
            side: 1,
          }).range(region.to),
        );
      }
      continue;
    }

    if (!singleLine) continue; // rendered by the block-decorations field

    if (claim(region.from, region.to)) {
      // The `to` of a single-line region must not pass the line end: once a
      // replace crosses the newline, CM6 throws "Decorations that replace
      // line breaks may not be specified via plugins".
      const to = Math.min(region.to, doc.lineAt(region.from).to);
      out.inline.push(
        // `from` goes to the widget as well: a click on the rendered formula
        // must find the region back via dataset.mathFrom and land inside the
        // body (the boundary positions no longer expand the source, see
        // selectionInMathBody).
        Decoration.replace({ widget: new MathWidget(region.content, false, region.from) }).range(
          region.from,
          to,
        ),
      );
    }
  }

  // ---- Wikilinks ([[target|alias]]) ----
  const wikiLinks: WikiLinkEntry[] = [];
  decorateWikiLinks(state, visibleFrom, visibleTo, exclude, active, claim, out, wikiLinks);

  wikiLinksPerView.set(view, wikiLinks);
  const set = Decoration.set(out.inline, true);
  perfEnd(t, "livePreview.inline", INLINE_FIELDS, doc.lines, visible.length, out.inline.length);
  return set;
}

// --------------------------------------------------------------------------
// Per-node decoration helpers
// --------------------------------------------------------------------------

const mathTokenRe = /(\$\$)|(\\[a-zA-Z]+|\\.)|([{}[\]^_&~])/g;

/** Obsidian-style syntax coloring of the raw math source shown while the
 *  cursor edits a formula: delimiters purple, commands red, braces/structure
 *  chars orange. Spans are disjoint (single regex pass). */
function highlightMathSource(
  doc: { sliceString(from: number, to?: number): string },
  region: { from: number; to: number },
  out: DecorationSink,
) {
  const text = doc.sliceString(region.from, region.to);
  if (text.length > 20_000) return;
  mathTokenRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = mathTokenRe.exec(text))) {
    const cls = m[1] ? "md-math-delim" : m[2] ? "md-math-cmd" : "md-math-brace";
    const from = region.from + m.index;
    out.inline.push(Decoration.mark({ class: cls }).range(from, from + m[0].length));
  }
}

/** Marker kind of a list item, which picks the line's marker slot width
 *  (`.li-b` / `.li-t` / `.li-o` in editor.css). Standard GFM: only `- [ ]` is
 *  a task — a bare `[ ]` line keeps its literal brackets. */
type ListMarkerKind = "li-b" | "li-t" | "li-o";

function listKind(
  doc: { sliceString(from: number, to?: number): string },
  mark: SyntaxNode,
): ListMarkerKind {
  const item = mark.parent;
  if (item && item.getChild("Task") !== null) return "li-t";
  return /^\d/.test(doc.sliceString(mark.from, mark.to)) ? "li-o" : "li-b";
}

/** End of the space/tab run at `pos`, capped at the end of its line. */
function whitespaceEnd(
  doc: { sliceString(from: number, to?: number): string; lineAt(pos: number): { to: number } },
  pos: number,
): number {
  const end = doc.lineAt(pos).to;
  let to = pos;
  while (to < end && /[ \t]/.test(doc.sliceString(to, to + 1))) to++;
  return to;
}

/** A line that is nothing but one marker and whitespace: the shape of an empty
 *  list item, whichever way the parser reads that line (see the bare-marker
 *  scan in buildInlineDecorations). */
const BARE_MARKER_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]*)$/;

/**
 * The item layout of one line: indent, line decoration and marker slot.
 *
 * Shared by the ListMark branch and the bare-marker scan so an empty item
 * looks identical before and after the parser accepts it. The literal indent
 * spaces are hidden and the line decoration pads + hangs instead (Obsidian
 * style) — applied on active lines too, so the layout never depends on the
 * caret. Only the marker slot is lifted back to editable source, and only
 * while the caret sits on the marker characters themselves.
 */
function decorateItemLine(
  doc: {
    sliceString(from: number, to?: number): string;
    lineAt(pos: number): { from: number; to: number };
  },
  line: { from: number; to: number },
  mark: { from: number; to: number },
  kind: ListMarkerKind,
  selections: readonly { from: number; to: number }[],
  out: DecorationSink,
  claim: (from: number, to: number) => boolean,
) {
  const spaces = mark.from - line.from;
  const depth = Math.min(16, Math.floor(spaces / 2)) * 2;
  out.inline.push(Decoration.line({ class: `md-list-line li-i${depth} ${kind}` }).range(line.from));
  if (spaces > 0 && claim(line.from, mark.from)) {
    out.inline.push(Decoration.replace({}).range(line.from, mark.from));
  }
  if (selections.some((r) => r.from <= mark.to && r.to >= mark.from)) return;
  decorateListMark(doc, mark, kind, out, claim);
}

/**
 * Renders the list marker (`-`, `*`, `+`, `1.`) per item kind:
 * task items hide the marker entirely (the checkbox from `- [ ]` becomes the
 * line's lead, matching Obsidian), bullets become a `•` glyph, ordered
 * markers stay visible but dimmed. Bullets and checkboxes also swallow the
 * whitespace after the marker: the widget then covers the item's whole marker
 * slot, so the item text starts exactly at the line's `--li-hang` (where
 * wrapped lines align) instead of a literal space further right.
 *
 * The whitespace stays inside the slot in every state, an empty item
 * included: the item text start is the slot end, so the caret of an empty item
 * (positioned at that same start) does not jump by one space width when the
 * first character — or an IME composition — lands. The caret is drawn by
 * `drawSelection()` from a measured rect, which holds at a widget boundary
 * even when the line has no text node left (verified in the app's WKWebView).
 */
function decorateListMark(
  doc: { sliceString(from: number, to?: number): string; lineAt(pos: number): { to: number } },
  mark: { from: number; to: number },
  kind: ListMarkerKind,
  out: DecorationSink,
  claim: (from: number, to: number) => boolean,
) {
  if (kind === "li-t") {
    // Hide the marker plus the gap before the `[ ]` checkbox.
    const to = whitespaceEnd(doc, mark.to);
    if (claim(mark.from, to)) {
      out.inline.push(Decoration.replace({}).range(mark.from, to));
    }
    return;
  }
  if (kind === "li-o") {
    out.inline.push(Decoration.mark({ class: "md-listmark" }).range(mark.from, mark.to));
    return;
  }
  const to = whitespaceEnd(doc, mark.to);
  if (claim(mark.from, to)) {
    out.inline.push(Decoration.replace({ widget: new ListBulletWidget() }).range(mark.from, to));
  }
}

function decorateHeading(
  doc: {
    sliceString(from: number, to?: number): string;
    lineAt(pos: number): { from: number; to: number; number: number };
  },
  node: SyntaxNode,
  level: number,
  out: DecorationSink,
  claim: (from: number, to: number) => boolean,
  isActive: boolean,
) {
  let mark: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "HeaderMark") {
      mark = child;
      break;
    }
  }
  if (!mark) return;
  // Hide the hashes plus following spaces so the text starts at the left edge.
  // On the active line they stay visible for editing.
  let contentFrom = mark.to;
  while (contentFrom < node.to && doc.sliceString(contentFrom, contentFrom + 1) === " ") {
    contentFrom++;
  }
  if (!isActive && contentFrom > mark.from && claim(mark.from, contentFrom)) {
    out.inline.push(Decoration.replace({}).range(mark.from, contentFrom));
  } else if (isActive) {
    // Raw `#` markers on the active line, dimmed like Obsidian's formatting.
    out.inline.push(Decoration.mark({ class: "md-hmark" }).range(mark.from, contentFrom));
  }
  out.inline.push(
    Decoration.mark({ class: `md-heading md-h${level}` }).range(contentFrom, node.to),
  );
}

/** Only hides the delimiters of emphasis / bold / strikethrough; the text
 *  styling (italic, bold, color) is drawn by emphasisMarksExtension — that
 *  rule must be able to recognize nodes mispaired inside math. */
function hideEmphasisMarks(
  node: SyntaxNode,
  out: DecorationSink,
  claim: (from: number, to: number) => boolean,
) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "EmphasisMark" && child.name !== "StrikethroughMark") continue;
    if (claim(child.from, child.to)) {
      out.inline.push(Decoration.replace({}).range(child.from, child.to));
    }
  }
}

function decorateInlineCode(
  node: SyntaxNode,
  out: DecorationSink,
  claim: (from: number, to: number) => boolean,
) {
  const marks: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "CodeMark") marks.push(child);
  }
  if (marks.length < 2) return;
  const first = marks[0];
  const last = marks[marks.length - 1];
  if (claim(first.from, first.to)) {
    out.inline.push(Decoration.replace({}).range(first.from, first.to));
  }
  if (claim(last.from, last.to)) {
    out.inline.push(Decoration.replace({}).range(last.from, last.to));
  }
  if (last.from > first.to) {
    out.inline.push(Decoration.mark({ class: "md-inline-code" }).range(first.to, last.from));
  }
}

/** Content-line styling for fenced code; hiding the fence lines themselves is
 *  the block-decorations field's job. */
function decorateFencedCodeLines(
  doc: {
    lineAt(pos: number): { from: number; to: number; number: number };
    line(n: number): { from: number; to: number };
  },
  node: SyntaxNode,
  out: DecorationSink,
) {
  let openLineNo = -1;
  let closeLineNo = -1;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "CodeMark") {
      const line = doc.lineAt(child.from);
      if (openLineNo === -1) openLineNo = line.number;
      else closeLineNo = line.number;
    }
  }
  if (openLineNo === -1) return;
  const startLine = openLineNo + 1;
  const endLine = closeLineNo === -1 ? doc.lineAt(node.to - 1).number : closeLineNo - 1;
  for (let n = startLine; n <= endLine; n++) {
    const line = doc.line(n);
    out.inline.push(Decoration.line({ class: "md-code-line" }).range(line.from));
  }
}

function decorateBlockquote(
  doc: {
    lineAt(pos: number): { from: number; to: number; number: number };
    line(n: number): { from: number; to: number };
  },
  node: SyntaxNode,
  selections: readonly { from: number; to: number }[],
  out: DecorationSink,
) {
  const firstLine = doc.lineAt(node.from).number;
  const lastLine = doc.lineAt(Math.max(node.from, node.to - 1)).number;
  for (let n = firstLine; n <= lastLine; n++) {
    const line = doc.line(n);
    const isActive = selections.some((r) => r.from <= line.to && r.to >= line.from);
    if (!isActive) {
      out.inline.push(Decoration.line({ class: "md-quote" }).range(line.from));
    }
  }
}
