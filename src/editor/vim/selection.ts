import { Vim, getCM } from "@replit/codemirror-vim";
import { EditorView } from "@codemirror/view";
import { VimMode } from "./vimrc";
import { VisualDoc, VisualVimState } from "./visual";

export function vimStateOf(
  view: EditorView,
): { insertMode?: boolean; visualMode?: boolean } | null {
  const cm = getCM(view) as unknown as {
    state?: { vim?: { insertMode?: boolean; visualMode?: boolean } };
  } | null;
  return cm?.state?.vim ?? null;
}

/** Visual selection: the text plus the covered doc range (⌘⇧B takes both the
 *  inserted heading and the landing point from here). */
export interface VisualSelection {
  /** The selection text (for linewise the whole line including the line
   *  break; for blockwise a per-line slice; for charwise the exact interval). */
  text: string;
  /** The doc position range covered by the selection. */
  from: number;
  to: number;
}

/**
 * The engine's sel (0-based line/ch, CM5 style) → the selection in visual
 * mode: linewise takes the whole line (including the line break), blockwise
 * takes the column interval per line (columns past the end are clamped to the
 * line end, that is how vim's block selection behaves), charwise takes the
 * character interval from the anchor to the caret (including the head
 * character). All three are computed from the engine's sel and never read the
 * CM selection — under linewise/blockwise the engine syncs only part of the
 * range into CM (measured: for a ⌃V block selection CM holds only the caret's
 * segment), so the engine's sel is authoritative. Exported for the gate that
 * locks the coordinate model.
 */
export function visualSelection(
  doc: VisualDoc,
  vimState: VisualVimState | null,
): VisualSelection | null {
  const sel = vimState?.sel;
  if (!vimState?.visualMode || !sel?.anchor || !sel.head) return null;
  const lineNo = (n: number) => Math.max(1, Math.min(n + 1, doc.lines));
  const aLine = lineNo(sel.anchor.line);
  const hLine = lineNo(sel.head.line);
  const first = Math.min(aLine, hLine);
  const last = Math.max(aLine, hLine);
  const from = doc.line(first).from;
  const to = doc.line(last).to;
  if (vimState.visualLine) {
    return { text: doc.sliceString(from, to), from, to };
  }
  if (vimState.visualBlock) {
    const startCh = Math.min(sel.anchor.ch, sel.head.ch);
    const endCh = Math.max(sel.anchor.ch, sel.head.ch) + 1; // vim's selection includes the head character
    const rows: string[] = [];
    for (let n = first; n <= last; n++) {
      const lineText = doc.line(n).text;
      rows.push(
        lineText.slice(Math.min(startCh, lineText.length), Math.min(endCh, lineText.length)),
      );
    }
    return { text: rows.join("\n"), from, to };
  }
  // charwise: the character positions of the anchor and the caret, sorted, then [smaller, larger+1) — including the head character.
  const posOf = (p: { line: number; ch: number }) => {
    const line = doc.line(lineNo(p.line));
    return Math.min(line.from + Math.max(0, p.ch), line.to);
  };
  const a = posOf(sel.anchor);
  const h = posOf(sel.head);
  const cf = Math.min(a, h);
  const ct = Math.min(Math.max(a, h) + 1, doc.length);
  return { text: doc.sliceString(cf, ct), from: cf, to: ct };
}

/**
 * The engine's visual selection, read without leaving visual mode.
 *
 * ⌘W's "quote this selection" only reads it — the user keeps the selection for
 * further motions — while ⌘⇧B takes it (takeVimVisual), because the block it
 * inserts consumes it.
 */
export function peekVimVisual(view: EditorView): VisualSelection | null {
  const cm = getCM(view) as unknown as { state?: { vim?: VisualVimState } } | null;
  const vim = cm?.state?.vim;
  if (!cm || !vim?.visualMode) return null;
  return visualSelection(view.state.doc, vim);
}

/**
 * The selection source for ⌘⇧B "select and insert" in vim visual mode: take
 * the engine-maintained selection (visualSelection) and leave visual mode.
 * Returning null means "not in visual mode" (the caller uses the CM selection
 * directly). Leaving happens here: the command has already consumed this
 * selection and the caret's later dispatch lands in the new block; keeping the
 * visual state would let the engine's next keystroke drag the caret back to
 * the old selection (which would still be highlighted).
 */
export function takeVimVisual(view: EditorView): VisualSelection | null {
  const selection = peekVimVisual(view);
  if (!selection) return null;
  const cm = getCM(view) as unknown as { state?: { vim?: VisualVimState } };
  (Vim as unknown as { exitVisualMode: (cm: unknown, moveHead?: boolean) => void }).exitVisualMode(
    cm,
    false,
  );
  return selection;
}

/** Whether the engine is drawing a block cursor right now. The criterion is
 *  copied verbatim from @replit/codemirror-vim's measureCursor
 *  (`vim && (!vim.insertMode || overwrite)`): in insert mode (non-replace) the
 *  block cursor layer renders empty, so the measure flush done for it has no
 *  object. overwrite is the flag the engine hangs on its own CM5-compatible
 *  state (the plain object inside getCM, not a CM6 field) and can only be
 *  read that way. */
export function vimDrawsBlockCursor(view: EditorView): boolean {
  const cm = getCM(view) as unknown as {
    state?: { vim?: { insertMode?: boolean }; overwrite?: boolean };
  } | null;
  const st = cm?.state;
  if (!st?.vim) return false;
  return !st.vim.insertMode || !!st.overwrite;
}

export function currentVimMode(view: EditorView): VimMode | null {
  const v = vimStateOf(view);
  if (!v) return null;
  if (v.insertMode) return "insert";
  if (v.visualMode) return "visual";
  return "normal";
}

export const SPECIAL_KEYS: Record<string, string> = {
  esc: "Escape",
  cr: "Enter",
  return: "Enter",
  enter: "Enter",
  tab: "Tab",
  space: "Space",
  bs: "Backspace",
  bar: "|",
  lt: "<",
  gt: ">",
  lead: "\\",
};
