import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { EditorState, Extension } from "@codemirror/state";
import { perfEnd, perfStart } from "@/perf/trace";
import { vimDrawsBlockCursor } from "./selection";

/**
 * Vim cursor paint: when the block cursor / caret layer changes, the measure
 * round runs in a microtask **inside the key task, before rendering**, so the
 * cursor lands in the same frame as the text and decoration DOM updates.
 * Both vim surfaces (the notes editor and the agent composer) mount this
 * extension: the notes editor's live preview and the composer's small
 * document differ only in `selectionAffects`, the flush contract is the same.
 *
 * Without it the cursor layers wait for CodeMirror's rAF measure:
 * - normal/visual motions (`j`/`k`/`h`/`l`) paint the block cursor one frame
 *   after the caret moved;
 * - a mode switch normal→insert leaves the old block cursor in the DOM for
 *   one frame next to the insert caret (both painters visible at once);
 * - a focus change waits for CodeMirror's 10 ms timer (`updateForFocusChange`)
 *   before `.cm-focused` reaches the DOM, so the unfocused outline cursor is
 *   painted first and the focus transaction pays a second measure round.
 *
 * Timing contract of the flush: queued as a **microtask** instead of running
 * synchronously inside the update. The engine's mode class flip
 * (`vim-mode-change` → `updateClass` flips `.cm-vimMode` on the scrollDOM)
 * happens after dispatch returns, within the same key task — reading the
 * coordinates synchronously computes a layout round with the "pre-flip"
 * styles, the class flip that follows invalidates that result, and the rAF
 * measure computes another round: one Esc, two layout rounds. The microtask
 * still runs inside this key task, before rendering (rAF / paint), so the
 * block cursor still lands in the same frame; but it comes after every
 * synchronous change of the task (including the class flip), so a single
 * measure round sees the final styles.
 *
 * Cost and gate: coordsAtPos **synchronously** runs a full measure round
 * (block cursor + selection layer + typewriter centering) and forces a style
 * recalculation + layout. Measured: 2.0 ms per doc/selection transaction,
 * 4.3 ms inside a formula block (real app). What it buys is only "the cursor
 * layer lands in the same frame", so it is paid only when **a layer really
 * moves**:
 *   - the document changed: the DOM of lines/decorations may be rebuilt and
 *     the caret layer is positioned from the new text;
 *   - the block-cursor state toggled (normal/visual ↔ insert): the two cursor
 *     layers swap painters, and the stale one must leave the DOM now;
 *   - or the engine is drawing the block cursor (normal/visual/replace) —
 *     under measureCursor's criterion the block cursor layer is empty in
 *     insert mode, so the flush has no target;
 *   - or this selection change can affect decorations (crossing a marker
 *     slot, hitting an inline trigger), so the line box may shift
 *     (the caller's `selectionAffects` is that upper bound; a surface without
 *     such decorations passes null).
 * When none holds (an insert-mode cursor move inside the text) the flush
 * buys no same-frame gain and only costs a full forced layout.
 */

/** The minimal view surface of the flush: exported as a pure structure so the
 *  timing contract ("runs inside a microtask, gives up when the view is gone")
 *  can be locked in a DOM-free gate. */
export interface FlushableView {
  dom: { isConnected: boolean };
  state: { selection: { main: { head: number } } };
  coordsAtPos(pos: number): unknown;
}

/**
 * Queues the cursor flush into a microtask. If the view is destroyed before
 * the microtask runs (file switch / window closed) the flush is abandoned — an
 * async callback must prove it is still current instead of writing blindly.
 */
export function scheduleVimCursorFlush(view: FlushableView): void {
  queueMicrotask(() => {
    if (!view.dom.isConnected) return;
    const t = perfStart();
    view.coordsAtPos(view.state.selection.main.head);
    perfEnd(t, "cursor.flush");
  });
}

/**
 * The criterion for the cursor flush (reason: see the comment block above).
 * Exported for the gate that locks the model (the root cause of the
 * mode-switch / normal-motion stutter in a vim surface).
 */
export function vimCursorNeedsFlush(
  start: EditorState,
  state: EditorState,
  drawsBlockCursor: boolean,
  docChanged: boolean,
  blockCursorToggled = false,
  selectionAffects: ((start: EditorState, state: EditorState) => boolean) | null = null,
): boolean {
  if (docChanged || blockCursorToggled) return true;
  if (drawsBlockCursor) return true;
  if (start.selection.eq(state.selection)) return false;
  return selectionAffects ? selectionAffects(start, state) : false;
}

/**
 * Refreshes CodeMirror's focus attributes (`cm-focused`) in a microtask
 * instead of its 10 ms timer (`updateForFocusChange` in @codemirror/view):
 * the timer paints the old focus state first (an outline block cursor / no
 * caret), then applies the focus transaction and pays another measure round.
 * `view.update([])` is the same refresh the timer performs, only before the
 * frame paints. The timer still runs afterwards and becomes a no-op because
 * `notifiedFocused` already matches `hasFocus`.
 */
function refreshFocusAttrs(view: EditorView): void {
  queueMicrotask(() => {
    if (!view.dom.isConnected) return;
    view.update([]);
    scheduleVimCursorFlush(view);
  });
}

/**
 * The cursor paint extension of a vim surface. `selectionAffects` is the
 * surface's own decoration-shift upper bound (the notes editor passes
 * `selectionAffectsDecos`; the composer has no live-preview markers and
 * passes null).
 */
export function vimCursorFlushExtension(
  selectionAffects: ((start: EditorState, state: EditorState) => boolean) | null = null,
): Extension {
  return ViewPlugin.fromClass(
    class {
      private lastBlockCursor: boolean;

      constructor(view: EditorView) {
        this.lastBlockCursor = vimDrawsBlockCursor(view);
      }

      update(u: ViewUpdate) {
        const draws = vimDrawsBlockCursor(u.view);
        const toggled = draws !== this.lastBlockCursor;
        this.lastBlockCursor = draws;
        if (!u.docChanged && !u.selectionSet && !toggled) return;
        if (
          !vimCursorNeedsFlush(
            u.startState,
            u.state,
            draws,
            u.docChanged,
            toggled,
            selectionAffects,
          )
        ) {
          return;
        }
        scheduleVimCursorFlush(u.view);
      }
    },
    {
      eventHandlers: {
        focus(_event, view) {
          refreshFocusAttrs(view);
          return false;
        },
        blur(_event, view) {
          refreshFocusAttrs(view);
          return false;
        },
      },
    },
  );
}
