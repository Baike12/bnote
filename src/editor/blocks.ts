import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { EditorState } from "@codemirror/state";
import { syntaxTreeAvailable } from "@codemirror/language";
import { getContextAt, insideFencedCodeByScan } from "./context";
import { readClipboardText, writeClipboardText } from "@/lib/clipboard";
import { useAppStore } from "@/state/appStore";
import { insertOwnLineBlock } from "./callouts";

/**
 * Inserts a math block (⌘M): it natively provides the skeleton of an aligned
 * environment — `\begin{align}…\end{align}` nested between the `$$`
 * delimiter lines, with the caret on the blank line inside the environment.
 *
 * Same shape as the `dm` / `#@` snippets, except that the shortcut reaches
 * it directly without typing a trigger word first. The alignment of the
 * equals signs and the line breaks are not pre-inserted: pressing Enter
 * inside an align environment is handled by alignEnter in matrix.ts (it adds
 * the alignment point `&` before the first bare relation operator and a ` \\`
 * at the line end), so the insertion only provides the environment and the
 * landing point.
 */
export function insertMathBlock(view: EditorView) {
  insertOwnLineBlock(
    view,
    ["$$", "\\begin{align}"],
    ["\\end{align}", "$$"],
    "input.bnote-math-block",
  );
}

export function insertInlineMath(view: EditorView) {
  wrapOrPlace(view, "$");
}

export function insertInlineCode(view: EditorView) {
  wrapOrPlace(view, "`");
}

/** The shape of `[[target]]` / `[[target|alias]]`, the same source as the rendering regex in livePreview. */
const WIKILINK_RE = /\[\[([^\[\]\n]+?)\]\]/g;

/**
 * The first link target on the caret's line (`[[target|alias]]` and
 * `[[target#heading]]` both yield the target); a `[[…]]` inside inline code
 * or fenced code does not count — that is sample text, not a link. Only one
 * link is allowed per line, so the first one is that line's link.
 */
export function wikilinkTargetOnLine(view: EditorView): string | null {
  const state = view.state;
  const line = state.doc.lineAt(state.selection.main.head);
  if (!line.text.includes("[[")) return null;
  // Once the syntax tree has parsed that line, getContextAt can tell fenced
  // code / inline code apart; the whole-line scan is only the fallback right
  // after a load, when the tree has not caught up yet (the same convention as
  // the list continuation on Enter). Scanning unconditionally would cost
  // O(lines before the caret) — about 4.5ms in a 10k-line document with the
  // caret at the bottom, paid on every press.
  if (!syntaxTreeAvailable(state, line.to) && insideFencedCodeByScan(state.doc, line.number)) {
    return null;
  }
  WIKILINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIKILINK_RE.exec(line.text))) {
    if (getContextAt(state, line.from + m.index + 2).code) continue;
    const raw = m[1];
    const pipe = raw.indexOf("|");
    const target = (pipe === -1 ? raw : raw.slice(0, pipe)).split("#")[0].trim();
    if (target) return target;
  }
  return null;
}

/**
 * Writes a link into the document: with a selection the selected text becomes
 * the alias (`[[target|alias]]` replaces the selection), otherwise it is
 * inserted at the caret and the caret lands after the link. Link syntax
 * characters inside the alias would truncate the link, so they are all
 * replaced with spaces.
 */
export function insertWikilinkText(view: EditorView, target: string) {
  const state = view.state;
  const range = state.selection.main;
  const alias = range.empty
    ? ""
    : state
        .sliceDoc(range.from, range.to)
        .replace(/[\[\]|\r\n]/g, " ")
        .trim();
  const insert = alias ? `[[${target}|${alias}]]` : `[[${target}]]`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: { anchor: range.from + insert.length },
    userEvent: "input.bnote-link",
  });
  view.focus();
}

/**
 * The fence info string: strips backticks and newlines (they would end the
 * fence early) and trims whitespace; empty = a bare ```.
 */
function fenceInfoString(langOverride?: string): string {
  const raw = langOverride ?? useAppStore.getState().settings.codeBlockLang;
  return raw.replace(/[`\r\n]/g, "").trim();
}

/**
 * Inserts a code block: without a selection it opens a fence with the
 * configured language at the caret and the caret lands on the inner blank
 * line; with a selection it wraps the covered lines in a fence (the fence
 * owns whole lines, so a selection inside a line extends to whole lines) and
 * both ends of the selection shift into the block.
 */
export function insertCodeBlock(view: EditorView, langOverride?: string) {
  const state = view.state;
  const range = state.selection.main;
  const open = "```" + fenceInfoString(langOverride);
  if (!range.empty) {
    const firstLine = state.doc.lineAt(range.from);
    // range.to may sit on the first column of an untouched line.
    const lastLine = state.doc.lineAt(Math.max(range.from, range.to - 1));
    const covered = state.sliceDoc(firstLine.from, lastLine.to);
    const openLen = open.length + 1;
    const mapPos = (p: number) => {
      if (p <= firstLine.from) return p;
      if (p <= lastLine.to) return firstLine.from + openLen + (p - firstLine.from);
      return firstLine.from + openLen + covered.length + 4 + (p - lastLine.to - 1);
    };
    view.dispatch({
      changes: { from: firstLine.from, to: lastLine.to, insert: `${open}\n${covered}\n\`\`\`` },
      selection: { anchor: mapPos(range.anchor), head: mapPos(range.head) },
      userEvent: "input.bnote-code-block",
    });
    view.focus();
    return;
  }
  insertOwnLineBlock(view, [open], ["```"], "input.bnote-code-block");
}

export function insertHorizontalRule(view: EditorView) {
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  const prefix = line.text.trim() === "" ? "" : "\n\n";
  view.dispatch({
    changes: { from: line.to, insert: prefix + "---\n" },
    selection: { anchor: line.to + prefix.length + 4 },
    userEvent: "input.bnote-insert",
  });
  view.focus();
}

/** The text of all non-empty selections (sorted by document position, multiple cursors joined by a newline). */
function selectedText(state: EditorState): string {
  const ranges = [...state.selection.ranges].sort((a, b) => a.from - b.from);
  return ranges
    .filter((r) => !r.empty)
    .map((r) => state.sliceDoc(r.from, r.to))
    .join(state.lineBreak);
}

/**
 * ⌘C: writes the selected content to the system clipboard. wry's WKWebView
 * sends ⌘ chords into the page as ordinary keydowns and the AppKit menu roles
 * never see them, so copy and paste must be implemented explicitly here;
 * without a selection it lets the event through (there is nothing to do
 * anyway).
 */
export function copySelection(view: EditorView): boolean {
  const text = selectedText(view.state);
  if (!text) return false;
  void writeClipboardText(text);
  return true;
}

/** ⌘X: writes to the clipboard and deletes the selected content. */
export function cutSelection(view: EditorView): boolean {
  const text = selectedText(view.state);
  if (!text) return false;
  void writeClipboardText(text);
  view.dispatch({
    changes: view.state.selection.ranges.map((r) => ({ from: r.from, to: r.to })),
    userEvent: "delete.cut",
  });
  return true;
}

/**
 * ⌘V: reads the system clipboard and replaces every selection (multiple
 * cursors paste the same text), with the caret landing after the inserted
 * text. The IPC is asynchronous: when it completes the action runs against
 * the then-current selections (changeByRange reads the resolved state), not
 * against the caret of the keystroke moment, so no stale write happens.
 */
export function pasteClipboard(view: EditorView): boolean {
  void readClipboardText().then((text) => {
    if (text === null) return;
    view.dispatch(
      view.state.changeByRange((range) => ({
        changes: { from: range.from, to: range.to, insert: text },
        range: EditorSelection.cursor(range.from + text.length),
      })),
      { userEvent: "input.paste", scrollIntoView: true },
    );
  });
  return true;
}

function wrapOrPlace(view: EditorView, open: string, close: string = open) {
  const state = view.state;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const sels: { anchor: number; head: number }[] = [];
  let delta = 0;

  for (const range of state.selection.ranges) {
    const { from, to } = range;
    const text = state.sliceDoc(from, to);
    changes.push({ from, to, insert: open + text + close });
    const innerStart = from + delta + open.length;
    sels.push({ anchor: innerStart, head: innerStart + text.length });
    delta += open.length + close.length;
  }

  view.dispatch({
    changes,
    selection: EditorSelection.create(sels.map((s) => EditorSelection.range(s.anchor, s.head))),
    userEvent: "input.bnote-insert",
  });
  view.focus();
}
