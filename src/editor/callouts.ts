import { EditorView } from "@codemirror/view";
import { EditorState, Text } from "@codemirror/state";
import { fenceStateScan, mathRegions } from "./context";
import { calloutRegions, type CalloutRegion } from "./callout";
import { anchorRegionAt } from "./calloutAnchor";
import { takeVimVisual } from "./vim/vim";
import { useAppStore } from "@/state/appStore";
import { calloutReturn } from "./todos";

/**
 * Inserts a block that occupies whole lines (```…``` / $$…$$ and the LaTeX
 * environment lines). open/close are given per line and concatenated line by
 * line (a math block is the two lines `$$` + `\begin{align}`, with the blank
 * line in between left for the caret). The delimiters must own a line each —
 * glued to the body they are neither a legal fence nor a block formula: the
 * current behavior replaces a blank line in place (clearing the pure
 * whitespace along the way), otherwise it inserts after the end of the
 * current line. The first line (the opening) is not indented, the remaining
 * lines (the environment line, the inner blank line, the closing) inherit
 * the indent of the current line (so the block stays inside the list item).
 * The caret position is derived from the constructed insert string — it
 * always lands after the indent of the inner blank line (the first content
 * position inside the block, ready to type).
 */
export function insertOwnLineBlock(
  view: EditorView,
  open: string[],
  close: string[],
  userEvent: string,
) {
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  const blank = line.text.trim() === "";
  const indent = blank ? "" : (line.text.match(/^\s*/)?.[0] ?? "");
  const openText = open.map((l, i) => (i === 0 ? l : indent + l)).join("\n");
  const closeText = close.map((l) => indent + l).join("\n");
  const insert = (blank ? "" : "\n") + openText + "\n" + indent + "\n" + closeText;
  const from = blank ? line.from : line.to;
  const cursor = from + (blank ? 0 : 1) + openText.length + 1 + indent.length;

  view.dispatch({
    changes: blank ? { from: line.from, to: line.to, insert } : { from, insert },
    selection: { anchor: cursor },
    userEvent,
  });
  view.focus();
}

/**
 * Inserts a Callout block (`:::` container, ⌘⇧B). Four landing cases:
 *
 *  - With a selection: "insert with selection" — a callout titled with the
 *    selected text is created after the line of the selection (a selection
 *    inside a fenced code block / display math block extends past that block,
 *    so the block is not cut in half), separated from the preceding text by
 *    one blank line, and the caret lands on the blank line inside the block
 *    so the explanation can be typed right away; the selected original stays
 *    in place and renders as an underlined dashed anchor (calloutAnchor.ts
 *    derives it from "title = body text"), and pressing ⌘⇧B again with the
 *    caret inside that anchor jumps to this block.
 *  - Without a selection, caret inside a callout: the round trip (jump back
 *    with a return memory; otherwise open a new block in place).
 *  - Without a selection, caret on an anchor: jump to the linked callout.
 *  - Otherwise: open an empty block in place — a blank line is replaced in
 *    place, otherwise it is inserted after the end of the current line. The
 *    inserted shape is two adjacent lines, the opening and the closing; the
 *    opening carries a trailing space as the title slot and the caret lands
 *    right after that slot — so a title can be typed immediately
 *    (`::: title`), and pressing Enter then yields the body line of the block
 *    (no blank line is pre-inserted between the two lines, so Enter does not
 *    have to delete a line first); pressing Enter without a title gives a
 *    titleless bare block. Both lines are always at column 0: callout.ts
 *    only recognizes column-0 markers, so an indented closing line could
 *    never close the block.
 */
export function insertCallout(view: EditorView) {
  // The selection of a vim visual mode must be taken from the engine first
  // (the CM selection of linewise/blockwise is incomplete) — that also exits
  // visual mode, so the command consumes this selection.
  const visual = takeVimVisual(view);
  const state = view.state;
  const range = state.selection.main;
  const sel =
    visual ??
    (range.empty
      ? null
      : { text: state.sliceDoc(range.from, range.to), from: range.from, to: range.to });
  const title = sel ? normalizeCalloutTitle(sel.text) : "";
  if (sel && title !== "") {
    insertTitledCallout(view, title, calloutInsertAnchor(state, sel.from, sel.to));
    return;
  }
  jumpOrInsertCallout(view);
}

/**
 * The single-line form of the selected content used as the title: newlines
 * (a multi-line selection) are squeezed into spaces and runs of whitespace
 * into a single space. A callout title is single-line syntax (the rest of
 * the opening line); after squeezing, the anchor matching end stays
 * whitespace-flexible (see calloutAnchor.findTitleMatches), so the original
 * text still matches at its place.
 */
function normalizeCalloutTitle(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * The landing point of "insert with selection": the end of the last line of
 * the "block" the selection is in. For plain text that is the last line of
 * the selection; a selection inside a fenced code block or a display math
 * block extends to the last line of that block — inserting in the middle of
 * the block would cut it in half (the fence / $$ would be torn apart), only
 * growing the callout after the whole block keeps it intact.
 */
export function calloutInsertAnchor(state: EditorState, from: number, to: number): number {
  const doc = state.doc;
  const end = Math.max(from, to - 1);
  let anchorLine = doc.lineAt(end).number;
  // Fenced code block: the line scan shares its source with the callout scan
  // (accurate even when the tree is not ready). When the last line of the
  // selection is inside a fence, look further down for the first line that
  // leaves the fence; the line before it is the closing line of the block
  // (for an unclosed fence reaching the end of the document, the last line).
  const inside = fenceStateScan(doc);
  if (inside[anchorLine - 1]) {
    let n = anchorLine;
    while (n <= doc.lines && inside[n - 1]) n++;
    anchorLine = Math.min(n - 1, doc.lines);
  }
  // Display math block: when the selection intersects the region, extend to
  // the last line of the region (the latest of those regions).
  for (const r of mathRegions(state)) {
    if (!r.display) continue;
    if (end >= r.from && from <= r.to) {
      const regionEnd = doc.lineAt(Math.max(r.from, r.to - 1)).number;
      if (regionEnd > anchorLine) anchorLine = regionEnd;
    }
  }
  return doc.line(anchorLine).to;
}

/**
 * Inserts a titled callout after `at` (the end of some line). Exactly one
 * blank line separates it from the preceding text: a non-empty landing line
 * gets two newlines (one blank line between the original text and the
 * opening), a landing line that is itself blank (the empty tail line of an
 * unclosed fence reaching the end of the document) gets only one. The caret
 * lands on the blank line inside the block (after the opening line), so
 * typing right away produces the block content; the content that followed
 * `at` is pushed behind the block.
 */
function insertTitledCallout(view: EditorView, title: string, at: number) {
  const doc = view.state.doc;
  const atLine = doc.lineAt(at);
  const prefix = atLine.text.trim() === "" ? "\n" : "\n\n";
  const head = `::: ${title}\n`;
  view.dispatch({
    changes: { from: at, insert: `${prefix}${head}\n:::` },
    selection: { anchor: at + prefix.length + head.length },
    scrollIntoView: true,
    userEvent: "input.bnote-callout",
  });
  view.focus();
}

/** The decision of one ⌘⇧B without a selection (a pure function, the
 *  contract lives in ops.test.ts):
 *  anchor-jump = the caret is on an anchor, jump to the linked callout;
 *  back = already inside a callout with a return memory, jump back;
 *  insert = open an empty block in place. */
export type CalloutPlan =
  { action: "anchor-jump"; region: CalloutRegion } | { action: "back" } | { action: "insert" };

export function planCalloutShortcut(
  doc: Text,
  callouts: CalloutRegion[],
  head: number,
  hasReturn: boolean,
): CalloutPlan {
  // The caret is inside some callout (boundary lines included, the same range
  // as the activity rule of the boundary lines): the round trip comes first —
  // having just jumped into the block, pressing again goes back; editing
  // inside a block with no return memory still opens a new block in place.
  if (callouts.some((c) => head >= c.from && head <= c.to)) {
    return hasReturn ? { action: "back" } : { action: "insert" };
  }
  const region = anchorRegionAt(doc, callouts, head);
  if (region) return { action: "anchor-jump", region };
  return { action: "insert" };
}

/** ⌘⇧B without a selection: anchor jump / round-trip jump back / insert an empty block in place. */
function jumpOrInsertCallout(view: EditorView) {
  const state = view.state;
  const doc = state.doc;
  const path = useAppStore.getState().currentFile ?? "";
  const head = state.selection.main.head;
  const plan = planCalloutShortcut(doc, calloutRegions(state), head, calloutReturn.has(path));
  if (plan.action === "back") {
    // Already inside a callout: go back to the body position from before the
    // jump (a line/column anchor, clamped to the line end when the line got
    // shorter).
    const saved = calloutReturn.get(path)!;
    calloutReturn.touch(path); // refresh the eviction order, the round trip can be taken repeatedly
    const line = doc.line(Math.min(saved.line, doc.lines));
    view.dispatch({
      selection: { anchor: Math.min(line.from + saved.col, line.to) },
      scrollIntoView: true,
    });
    view.scrollDOM.scrollTop = Math.max(0, Math.min(saved.scroll, view.scrollDOM.scrollHeight));
    return;
  }
  if (plan.action === "anchor-jump") {
    const headLine = doc.lineAt(head).number;
    calloutReturn.set(path, {
      line: headLine,
      col: head - doc.lineAt(head).from,
      scroll: Math.round(view.scrollDOM.scrollTop),
    });
    // The landing point = the end of the opening line (after the title
    // slot): the same position as "when creating a block from a selection
    // the caret lands in the title slot"; with the caret already inside the
    // block, pressing ⌘⇧B again jumps back.
    view.dispatch({
      selection: { anchor: doc.line(plan.region.openLine).to },
      scrollIntoView: true,
    });
    return;
  }
  insertEmptyCallout(view);
}

/** Inserts an empty callout block in place (a blank line is replaced in place, otherwise it is inserted after the end of the current line). */
function insertEmptyCallout(view: EditorView) {
  const state = view.state;
  const line = state.doc.lineAt(state.selection.main.head);
  const blank = line.text.trim() === "";
  const open = "::: ";
  const from = blank ? line.from : line.to;
  view.dispatch({
    changes: blank
      ? { from: line.from, to: line.to, insert: `${open}\n:::` }
      : { from: line.to, insert: `\n${open}\n:::` },
    selection: { anchor: from + (blank ? 0 : 1) + open.length },
    userEvent: "input.bnote-callout",
  });
  view.focus();
}
