import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { EditorState, Text } from "@codemirror/state";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { indentUnit, syntaxTreeAvailable } from "@codemirror/language";
import { fenceStateScan, insideFencedCode } from "./context";
export {
  toggleTodo,
  toggleList,
  DAILY_FILE_RE,
  planHeaderTodoJump,
  resetHeaderTodoReturnForTest,
  resetCalloutReturnForTest,
  jumpHeaderTodos,
  toggleWrap,
} from "./todos";
export type { ListKind, HeaderTodoPlan } from "./todos";
export { insertCallout, calloutInsertAnchor, planCalloutShortcut } from "./callouts";
export type { CalloutPlan } from "./callouts";
export {
  insertMathBlock,
  insertInlineMath,
  insertInlineCode,
  wikilinkTargetOnLine,
  insertWikilinkText,
  insertCodeBlock,
  insertHorizontalRule,
  copySelection,
  cutSelection,
  pasteClipboard,
} from "./blocks";

/** Text-editing operations shared by commands and keybindings. */

export const BULLET_ITEM_RE = /^([ \t]*)([-*+])([ \t]+)(\[[ xX]\][ \t]+)?(.*)$/;
export const ORDERED_ITEM_RE = /^([ \t]*)(\d+[.)])([ \t]+)(\[[ xX]\][ \t]+)?(.*)$/;

const LEADING_WS_RE = /^[ \t]*/;

type Edit = { from: number; to: number; insert: string };

/** One indent level, written the way the line already is: a single tab for
 *  tab-indented lines, otherwise one indent unit (the same step Shift-Tab
 *  removes). */
function dedentOneLevel(indent: string, unit: string): string {
  if (indent.startsWith("\t")) return indent.slice(1);
  return indent.slice(Math.min(unit.length, indent.length));
}

/** Number for an ordered item that just moved up to `indent`: one past the
 *  nearest preceding sibling at that level, or 1 when there is none. A blank
 *  line, a shallower line or a non-list line ends the walk — the list is over. */
function orderedNumberAtLevel(doc: Text, lineNo: number, indent: string): number {
  for (let n = lineNo - 1; n >= 1; n--) {
    const text = doc.line(n).text;
    if (text.trim() === "") break;
    const lead = LEADING_WS_RE.exec(text)![0];
    if (lead.length < indent.length) break;
    if (lead.length > indent.length) continue; // deeper: a child of the previous item
    if (lead !== indent) break;
    const m = ORDERED_ITEM_RE.exec(text);
    if (!m) break;
    return parseInt(m[2], 10) + 1;
  }
  return 1;
}

/** Renumbers the ordered siblings after `lineNo` so the list stays sequential
 *  once a new item took number `number`. Only items already sitting in exactly
 *  that slot are rewritten — hand-written `1. 1. 1.` or deliberately
 *  out-of-order lists are left alone, the same rule lang-markdown's
 *  renumberList uses. */
function bumpFollowingOrdered(
  doc: Text,
  lineNo: number,
  indent: string,
  number: number,
  delim: string,
  out: Edit[],
): void {
  let want = number;
  for (let n = lineNo + 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    if (text.trim() === "") break;
    const lead = LEADING_WS_RE.exec(text)![0];
    if (lead.length < indent.length) break;
    if (lead.length > indent.length) continue;
    if (lead !== indent) break;
    const m = ORDERED_ITEM_RE.exec(text);
    if (!m || m[2].slice(-1) !== delim) break;
    if (parseInt(m[2], 10) !== want) break;
    const at = doc.line(n).from + lead.length;
    out.push({ from: at, to: at + m[2].length, insert: String(want + 1) + delim });
    want++;
  }
}

/**
 * Enter on a list line, bnote-style: keep the item's EXACT leading whitespace
 * and repeat the marker (fresh unchecked box for todos, next number for ordered
 * lists) so nested items stay aligned. lang-markdown's
 * insertNewlineContinueMarkup would expand tab indentation to spaces
 * (countColumn), which livePreview then renders as a much deeper indent than
 * the tab-indented siblings — and its empty-item handling leaves stray blank
 * lines behind. Everything is handled here instead, identically for bullets,
 * todos and ordered lists:
 *
 *   Enter on a non-empty item        → new sibling at the same level
 *   Enter on an empty nested item    → drop one level (marker kept)
 *   Enter on an empty top-level item → leave the list (marker stripped)
 *
 * A cursor sitting on the marker (e.g. right after toggling the checkbox)
 * continues the item from its end, and a cursor before the marker opens a blank
 * line above. Non-list lines, blockquotes and non-markdown contexts fall
 * through to insertNewlineContinueMarkup.
 */
export function enterContinueListItem(view: EditorView): boolean {
  const state = view.state;
  const indentUnitText = state.facet(indentUnit);
  // No number sequence continuation with multiple cursors: changeByRange
  // composes the changes of all ranges as start-document coordinates, and a
  // continuation change could land inside another cursor's edit range, which
  // garbles the composed result (the primary edit itself stays within its own
  // line, and the ranges do not overlap).
  const renumber = state.selection.ranges.length === 1;
  let handledAll = true;
  const changes = state.changeByRange((range) => {
    const unhandled = () => {
      handledAll = false;
      return { range };
    };
    if (!range.empty) return unhandled();
    let pos = range.from;
    // Inside a fenced code block the markup is literal text — never continue.
    // When the tree is not ready yet (file just loaded) the shared decision
    // falls back to the line scan internally, so the guard always holds.
    if (insideFencedCode(state, pos)) return unhandled();
    // markdown-only editor: this gate only matters against nested-language
    // regions, and only the parsed tree knows about them. With an empty tree
    // isActiveAt is false for EVERY position (Tree.empty's top node carries no
    // language data) — bnote and lang-markdown would both bail and Enter would
    // fall through to a plain newline: no `- [ ] ` continuation, cursor at the
    // line start. Exactly the "occasional after file switch" bug.
    if (
      syntaxTreeAvailable(state, state.doc.length) &&
      !markdownLanguage.isActiveAt(state, pos, -1) &&
      !markdownLanguage.isActiveAt(state, pos, 1)
    ) {
      return unhandled();
    }
    const line = state.doc.lineAt(pos);
    const bulletMatch = BULLET_ITEM_RE.exec(line.text);
    const orderedMatch = bulletMatch ? null : ORDERED_ITEM_RE.exec(line.text);
    const m = bulletMatch ?? orderedMatch;
    if (!m) return unhandled();
    const [, indent, marker, gap, box, content] = m;
    const markerLen = indent.length + marker.length + gap.length + (box?.length ?? 0);
    if (pos < line.from + markerLen) {
      // Cursor on the leading whitespace or the marker itself (e.g. right
      // where toggling the checkbox drops it). Falling through to
      // lang-markdown here expands tab indent to spaces — the deep-indent
      // bug — so handle these positions directly.
      if (pos <= line.from + indent.length) {
        // Before the bullet: plain blank line above (no indent copy — the
        // item line already carries its own).
        return {
          changes: { from: line.from, insert: state.lineBreak },
          range: EditorSelection.cursor(line.from + state.lineBreak.length),
        };
      }
      // On the marker/gap/box: continue with a fresh item from the line end.
      pos = line.to;
    }

    if (content.trim() === "") {
      // Empty item. Nested: lose one level of indent but keep the item, so
      // repeated Enter walks back out one level at a time. Top level: leave the
      // list — strip the marker and anything after it.
      if (indent.length === 0) {
        return {
          changes: { from: line.from, to: line.to, insert: "" },
          range: EditorSelection.cursor(line.from),
        };
      }
      const edits: Edit[] = [];
      const newIndent = dedentOneLevel(indent, indentUnitText);
      const delim = orderedMatch ? marker.slice(-1) : "";
      let head = marker;
      if (orderedMatch) {
        const number = orderedNumberAtLevel(state.doc, line.number, newIndent);
        head = `${number}${delim}`;
        if (renumber) bumpFollowingOrdered(state.doc, line.number, newIndent, number, delim, edits);
      }
      const text = newIndent + head + gap + (box ?? "");
      edits.push({ from: line.from, to: line.to, insert: text });
      return {
        changes: edits,
        range: EditorSelection.cursor(line.from + text.length),
      };
    }

    // Continue / split: absorb surrounding whitespace like lang-markdown does.
    let from = pos;
    let to = pos;
    while (from > line.from && /\s/.test(line.text[from - line.from - 1])) from--;
    while (to < line.to && /\s/.test(line.text[to - line.from])) to++;
    const edits: Edit[] = [];
    const delim = orderedMatch ? marker.slice(-1) : "";
    const head = orderedMatch ? `${parseInt(marker, 10) + 1}${delim}` : marker;
    if (orderedMatch && renumber) {
      // The new item owns the number after this one; the items below it shift.
      bumpFollowingOrdered(state.doc, line.number, indent, parseInt(marker, 10) + 1, delim, edits);
    }
    const insert = `${head}${gap}${box ? "[ ] " : ""}`;
    edits.push({ from, to, insert: state.lineBreak + indent + insert });
    return {
      changes: edits,
      range: EditorSelection.cursor(from + state.lineBreak.length + indent.length + insert.length),
    };
  });
  if (!handledAll) return false;
  view.dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
}

export function toggleHeading(view: EditorView, level: number) {
  const state = view.state;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const seenLines = new Set<number>();

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.head);
    if (seenLines.has(line.number)) continue;
    seenLines.add(line.number);

    const existing = line.text.match(/^(#{1,6})(\s+|$)/);
    const prefix = "#".repeat(level) + " ";
    if (existing) {
      const insert = existing[1].length === level ? "" : prefix;
      changes.push({ from: line.from, to: line.from + existing[0].length, insert });
    } else {
      changes.push({ from: line.from, insert: prefix });
    }
  }
  if (changes.length === 0) return;

  view.dispatch({
    changes,
    userEvent: "input.bnote-heading",
  });
}

/**
 * The level a new heading inherits: the nearest ATX heading above `lineNo`
 * outside fenced code (a heading added under a `##` section is an H2, so the
 * outline keeps its shape without re-picking the level). A document without
 * any heading above starts at H1.
 */
export function previousHeadingLevel(state: EditorState, lineNo: number): number {
  const doc = state.doc;
  const fences = fenceStateScan(doc);
  for (let n = lineNo - 1; n >= 1; n--) {
    if (fences[n - 1]) continue;
    const m = /^(#{1,6})(?:[ \t]+|$)/.exec(doc.line(n).text);
    if (m) return m[1].length;
  }
  return 1;
}

/**
 * The heading level cycle (repeating the same shortcut): body -> the previous
 * heading's level -> one level deeper -> ... -> body. A body line inherits the
 * level of the heading above it; H5/H6 are only reachable through "set to
 * N-level heading", and the next step from them is also "unset". With multiple
 * cursors or a multi-line selection each line advances one step; the leftover
 * automatic numbering is cleaned up by the command layer.
 */
export function cycleHeading(view: EditorView) {
  const state = view.state;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const seenLines = new Set<number>();

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.head);
    if (seenLines.has(line.number)) continue;
    seenLines.add(line.number);

    const existing = line.text.match(/^(#{1,6})(\s+|$)/);
    if (!existing) {
      const level = previousHeadingLevel(state, line.number);
      changes.push({ from: line.from, insert: "#".repeat(level) + " " });
    } else if (existing[1].length < 4) {
      const level = existing[1].length;
      changes.push({ from: line.from, to: line.from + level, insert: "#".repeat(level + 1) });
    } else {
      changes.push({ from: line.from, to: line.from + existing[0].length, insert: "" });
    }
  }
  if (changes.length === 0) return;

  view.dispatch({
    changes,
    userEvent: "input.bnote-heading",
  });
}

/**
 * One level up: H(n) → H(n−1), H1 → body. Body lines are left untouched —
 * there is no level to raise. The command layer precomputes whether the main
 * line was an H1 (that is when the leftover auto number has to be dropped).
 */
export function promoteHeading(view: EditorView) {
  const state = view.state;
  const changes: { from: number; to: number; insert: string }[] = [];
  const seenLines = new Set<number>();

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.head);
    if (seenLines.has(line.number)) continue;
    seenLines.add(line.number);
    const existing = /^(#{1,6})(\s+|$)/.exec(line.text);
    if (!existing) continue;
    const level = existing[1].length;
    if (level === 1) {
      changes.push({ from: line.from, to: line.from + existing[0].length, insert: "" });
    } else {
      changes.push({ from: line.from, to: line.from + level, insert: "#".repeat(level - 1) });
    }
  }
  if (changes.length === 0) return;

  view.dispatch({
    changes,
    userEvent: "input.bnote-heading",
  });
}

/** The todo prefix toggleTodo inserts; cursors in the prefix zone land behind it. */
export const TODO_PREFIX = "- [ ] ";
