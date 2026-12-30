import { Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { documentPath, docPathField, initialDocPath } from "./docPath";
import { setActiveEditor } from "./api";
import { EditorView, keymap, drawSelection } from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
} from "@codemirror/commands";
import { search, highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdownExtensions, codeHighlighting } from "./markdown";
import { insertNewlineContinueMarkup, deleteMarkupBackward } from "@codemirror/lang-markdown";
import { livePreviewExtension, configureLivePreview, selectionAffectsDecos } from "./livePreview";
import { mathRegionsField } from "./context";
import { calloutRegionsField } from "./callout";
import { emphasisMarksExtension } from "./emphasisMarks";
import { typewriterExtension } from "./typewriter";
import { imeOnEditorFocus, imeSwitchExtension } from "./imeSwitch";
import { dailySyncExtension } from "@/daily/extension";
import { dailyMarksExtension } from "@/daily/marks";
import { footprintZoneExtension, footprintMarksExtension } from "@/footprint/extension";
import { snippetsExtension, deleteDollarPair, deleteScriptBraces } from "./snippets/extension";
import { matrixEnter } from "./snippets/matrix";
import { configureLatexSuite } from "./snippets/config";
import { installMathMotionClamp } from "./motionClamp";
import { notesColumnEditable } from "@/study/layoutModel";
import { autoNumberEnabledFor, numberingMayChange, renumberHeadings } from "./numbering";
import {
  vimModeExtension,
  vimKeyCaptureExtension,
  commandMappingKeymap,
  vimVisualHighlight,
  currentVimMode,
  vimActiveLine,
} from "./vim/vim";
import { vimCursorFlushExtension } from "./vim/cursorFlush";
import { cutSelection, copySelection, pasteClipboard } from "./ops";
import { selectMainColumn, useAppStore } from "@/state/appStore";
import { enterContinueListItem } from "./ops";
import { editorPerfProbe } from "@/perf/editorProbe";
import { vimMappings } from "./vim/loader";
import type { VimMapping } from "./vim/vimrc";

export interface EditorCallbacks {
  /** Fired on any document change (autosave hook). */
  onDocChanged: () => void;
  /** Fired on cursor/selection moves (status bar). */
  onCursorMoved: () => void;
}

/**
 * In vim's normal/visual modes Backspace/Enter *move* instead of editing, so
 * the LaTeX Suite key enhancements must pass through untouched. The gate lives
 * at the binding site (setup) rather than in the feature module, so snippets
 * never depend on the vim engine.
 */
function vimAllowsEdit(view: EditorView): boolean {
  return !useAppStore.getState().settings.vim || currentVimMode(view) === "insert";
}

/** Backspace: LaTeX Suite's autoDelete$ goes first (it drops both `$` when
 *  the caret sits between them in a formula); the same applies to the empty
 *  braces bnote appends for sub/superscripts (`_{|}`/`^{|}` deletes `_`/`^`
 *  with them). Everything else falls back to the markdown delete logic below. */
function backspace(view: EditorView): boolean {
  if (!vimAllowsEdit(view)) return false;
  return deleteDollarPair(view) || deleteScriptBraces(view);
}

/** Enter inside a matrix environment inserts a ` \\` line break (Shift+Enter
 *  only moves the caret). */
function enterInMatrix(view: EditorView, shift: boolean): boolean {
  if (!vimAllowsEdit(view)) return false;
  return matrixEnter(view, shift);
}

const vimCompartment = new Compartment();
const typewriterCompartment = new Compartment();
const livePreviewCompartment = new Compartment();
const vimCommandMapCompartment = new Compartment();
const editableCompartment = new Compartment();

/** The vim engine extensions mounted together with vim mode. */
function vimExtensions(): Extension[] {
  return [
    // The current-line shade is mounted together with vim: vimActiveLine
    // draws cm-activeLine with the decoration model, and its visibility
    // criterion is literally the engine's cm-vimMode class (the block cursor
    // criterion) — so it does not rely on an ancestor class selector and a
    // stale style cannot cover the whole viewport on Esc/i.
    vimModeExtension(),
    // vimKeyCaptureExtension: in normal/visual mode the engine sees the key
    // before the whole keymap chain (root cause and contract: see the
    // capture dispatch comment block in vim.ts).
    vimKeyCaptureExtension(),
    vimActiveLine(),
    vimVisualHighlight(),
    vimCursorFlushExtension(selectionAffectsDecos),
  ];
}

/**
 * The compartment contents for a state born from the current store state.
 *
 * One builder for every birth of an editor state: createEditor and the file
 * switch (loadDocument/reloadDocument) both inject these into the state's
 * initial extension list, so the state is complete at creation — no follow-up
 * transaction restores vim/typewriter/live preview/editable after a setState,
 * and no async pass sits between a switch and its final state.
 */
function compartmentExtensions(): Extension[] {
  const state = useAppStore.getState();
  const { settings } = state;
  configureLivePreview({ mathPreview: settings.mathPreview });
  configureLatexSuite(settings.latex);
  const mappings = vimMappings();
  return [
    livePreviewCompartment.of(settings.livePreview ? livePreviewExtension() : []),
    typewriterCompartment.of(
      settings.typewriter ? typewriterExtension(settings.typewriterPosition) : [],
    ),
    vimCompartment.of(settings.vim ? vimExtensions() : []),
    vimCommandMapCompartment.of(settings.vim ? commandMappingKeymap(mappings) : []),
    // Read-only is the pane's mode, not the document's (see
    // notesColumnEditable): a state is born with the editable facet the
    // current arrangement asks for.
    editableCompartment.of(
      EditorView.editable.of(
        notesColumnEditable(state.mode, selectMainColumn(state), settings.notesPositionLocked),
      ),
    ),
  ];
}

export interface EditorCreateOptions {
  /**
   * The "auto send" switch of todo sync: on for normal notes (typing a todo
   * sends it into today's daily note), off for project cards — project todos
   * only travel when dragged into the daily note or sent with the send
   * shortcut.
   */
  allowAutoSend?: boolean;
  /** Extra extensions for this instance (the project card's drag handles, etc.),
   *  registered in the same batch as the base extensions. */
  extraExtensions?: Extension[];
  /** The file the view is created for. Set together with a non-empty `doc` when
   *  a document is reused across instances; a view must never hold a document
   *  while claiming to be an unnamed buffer (see docPath.ts). */
  docPath?: string | null;
}

/**
 * The static halves of the extension list, split around the compartments so a
 * rebuilt state (file switch / reload) can insert a fresh compartment
 * configuration at the same precedence position without rebuilding the static
 * extension objects.
 */
function extensionParts(
  callbacks: EditorCallbacks,
  options: EditorCreateOptions = {},
): { before: Extension[]; after: Extension[] } {
  const before: Extension[] = [
    // Key-latency probe: it only measures (capture-phase keydown → the frame
    // that shows the result) and allocates on slow/full tracing, so it stays
    // first where it sees the raw keydown before any handler.
    editorPerfProbe(),

    // The file the view starts on: a reused document (layout handoff) is born
    // knowing its path, so no rule ever reads it as an unnamed buffer.
    initialDocPath.of(options.docPath ?? null),

    // Snippet Tab handling takes precedence over everything else.
    snippetsExtension(),

    // Multi-range selections: vim's blockwise mode (Ctrl-V) is "one range per
    // line" inside the engine — y/d/c/p run per range (Vim.forEachSelection →
    // cm.listSelections()), and per-line edits inside a block rely on it too.
    // CM6 disables that facet by default, so any multi-range selection is
    // squashed into the main range by tr.newSelection.asSingle() when the
    // transaction lands: selecting three lines and pressing y copies only one
    // line (while the drawing shows the full block — the two disagree). With
    // it enabled the engine's per-line ranges reach the state unchanged, so
    // drawing and copy/delete see the same geometry.
    EditorState.allowMultipleSelections.of(true),

    // lang-markdown ships its own Enter/Backspace in a Prec.high keymap
    // (insertNewlineContinueMarkup / deleteMarkupBackward). Without a higher
    // precedence its Enter wins outright, and the list-specific behavior in
    // ops.ts never runs — tab indentation gets expanded to spaces and an empty
    // nested item grows a blank line instead of moving up a level. Prec.highest
    // keeps the list Enter in charge; every non-list line still falls through
    // to lang-markdown below.
    // Enter inside a matrix environment is bound before list continuation: in
    // \begin{pmatrix}…\end{pmatrix} the Enter that inserts a ` \\` line
    // break is the wanted one (Tab inserting ` & ` works the same way, see
    // the snippet key table).
    Prec.highest(
      keymap.of([
        { key: "Enter", run: (view) => enterInMatrix(view, false) },
        { key: "Shift-Enter", run: (view) => enterInMatrix(view, true) },
        { key: "Enter", run: enterContinueListItem },
      ]),
    ),

    markdownExtensions(),
    codeHighlighting(),
    // Styling for emphasis (italic/bold/strikethrough): the syntax highlight
    // tags color by node range, and when lezer misreads a `_` subscript in a
    // formula as Emphasis it paints the whole prose in between, so this
    // math-aware decoration has to draw it (see emphasisMarks.ts).
    emphasisMarksExtension(),

    docPathField,
    // The math region cache: the field maps regions through ordinary edits and
    // re-scans only when pairing can change (see context.ts). Declared before
    // the decoration fields that read it, so they see this transaction's value.
    mathRegionsField,
    // Callout regions follow the same rule and read the math field above.
    calloutRegionsField,
    // The focused instance is the one the command layer acts on (getView). The
    // project view holds both a project card and a daily note editor, so
    // "the last one mounted" points at the wrong target after the user clicks
    // back and forth.
    EditorView.domEventHandlers({
      focusin: (_event, view) => {
        setActiveEditor(view);
        // A missed native hand-off happens when the mode change lands before
        // this view has an NSTextInputContext. This focus event is the proof
        // that one now exists, so reconcile there instead of polling on a timer.
        imeOnEditorFocus();
        return false;
      },
    }),
  ];
  const after: Extension[] = [
    // IME follow (self-gates on settings.vim + settings.ime.enabled).
    imeSwitchExtension(),

    // Cross-file todo sync: checks, subtodos and renames are mirrored into
    // the daily note (it passes straight through until the link index is
    // loaded).
    dailySyncExtension({ allowAutoSend: options.allowAutoSend }),
    // Visual marker for linked todos (an in-viewport line decoration, an
    // absolutely positioned pseudo-element that occupies only the marker
    // slot).
    dailyMarksExtension(),
    // Today's footprint: the end of today's daily note aggregates the blocks
    // other files recorded today (referenced, read-only); the collected lines
    // on the source side get a pip. It gates itself: not today's daily note
    // or an empty index passes straight through.
    footprintZoneExtension(),
    footprintMarksExtension(),

    history(),
    search({
      top: true,
    }),
    highlightSelectionMatches(),

    keymap.of([
      // Mod-c/Mod-x/Mod-v must be implemented explicitly here: wry's
      // WKWebView claims Mod chords at the view layer and delivers them to
      // the page as plain keydown events, so the AppKit Edit menu roles never
      // receive the events and WebKit does not perform the clipboard action on
      // keydown either (Mod-a only works because defaultKeymap has a
      // Mod-a → selectAll JS binding). The clipboard payload itself goes
      // through lib/clipboard.
      { key: "Mod-c", run: copySelection },
      { key: "Mod-x", run: cutSelection },
      { key: "Mod-v", run: pasteClipboard },
      // Markdown-aware Enter/Backspace fallback: continue lists, but do NOT
      // carry indentation into code fences (a plain newline keeps fences
      // closable). List lines never get here — the Prec.highest binding above
      // takes them.
      { key: "Enter", run: insertNewlineContinueMarkup },
      // LaTeX Suite's autoDelete$ runs before the markdown delete logic; in
      // vim's normal/visual modes Backspace is "move left", so it has to be
      // handed back to the engine untouched.
      { key: "Backspace", run: backspace },
      { key: "Backspace", run: deleteMarkupBackward },
      ...searchKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      { key: "Tab", run: indentMore, shift: indentLess },
    ]),

    EditorView.lineWrapping,
    // The single writer of cursor geometry: the timing of the native caret's
    // painting is decided inside WebKit — during the DOM rebuild caused by a
    // list marker slot / indent it paints one frame with the old inline offset
    // (the user sees the "caret flash to the line start"), and correct
    // JS-side selection state cannot constrain it. drawSelection replaces the
    // caret with CM6's measured .cm-cursor, positioned from that frame's
    // measure (the updateListener below flushes it into the same frame when
    // vim is on), so the DOM rebuild has no visible window.
    // Normal/visual modes are unaffected: the shim's .cm-vimMode rule keeps
    // hiding the CM6 cursor layer and shows only the engine's block cursor.
    // Steady cursor: the blink animation is turned off globally by
    // `.cm-cursorLayer { animation: none }` in editor.css (the normal cursor
    // layer and the vim block cursor layer share that class), so the blink
    // rhythm is not configured here.
    drawSelection(),
    EditorView.theme({
      "&": { height: "100%" },
      ".cm-scroller": {
        overflow: "auto",
        fontFamily:
          "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
      },
      "&.cm-focused": { outline: "none" },
      // CM6's baseTheme gives the gutter a light gray background (for the
      // light scenario), which under a dark theme becomes a white column
      // inserted into the editor. The gutter only appears on the project board
      // (drag handles); theming it uniformly also keeps future gutters from
      // hitting the same spot.
      ".cm-gutters": {
        backgroundColor: "transparent",
        color: "var(--text-faint, #67676d)",
        border: "none",
      },
      ".cm-content": { caretColor: "var(--accent, #f5a83c)" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent, #f5a83c)" },
    }),
    // Suppress the macOS inline predictive-text / autocorrect popup while
    // typing English in the note body.
    EditorView.contentAttributes.of({
      autocorrect: "off",
      autocapitalize: "off",
      autocomplete: "off",
      spellcheck: "false",
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) callbacks.onDocChanged();
      if (u.selectionSet || u.docChanged) callbacks.onCursorMoved();
      // Auto heading numbering: renumber once after a document change (an
      // input.bnote-renumber transaction no longer triggers, which prevents a
      // loop). Dispatching directly inside updateListener is forbidden, so it
      // goes into a microtask — it still completes before this frame paints,
      // and undo groups it with the original edit.
      // Undo/redo never triggers it: otherwise the numbering would be undone
      // and immediately restored, so undo could never fully revert it.
      if (
        u.docChanged &&
        !u.transactions.some(
          (t) =>
            t.isUserEvent("input.bnote-renumber") || t.isUserEvent("undo") || t.isUserEvent("redo"),
        ) &&
        autoNumberEnabledFor(documentPath(u.state), useAppStore.getState().settings) &&
        numberingMayChange(u.transactions)
      ) {
        const view = u.view;
        queueMicrotask(() => {
          // isConnected: the view may already be destroyed before the
          // microtask runs (file switch / window closed).
          if (
            autoNumberEnabledFor(documentPath(u.state), useAppStore.getState().settings) &&
            view.dom.isConnected
          ) {
            renumberHeadings(view);
          }
        });
      }
    }),
    // This instance's own extensions (the project card's drag handles) come
    // after the base extensions: they do not change the existing precedence,
    // they only add another layer of decorations/gutters.
    ...(options.extraExtensions ?? []),
  ];
  return { before, after };
}

/**
 * The base extensions of each editor instance. Deliberately kept per view
 * instead of in one global variable: study mode's middle content editor and
 * the right-hand notes editor each build an instance, and loadDocument
 * replaces the whole state's extensions — a global would let the later
 * instance push its own extensions (including its updateListener callback)
 * into the earlier instance's state, so typing in the middle column would
 * trigger the notes editor's autosave and overwrite the notes file with what
 * the notes pane held at that moment.
 */
type ExtensionParts = { before: Extension[]; after: Extension[] };
const partsByView = new WeakMap<EditorView, ExtensionParts>();

export function baseExtensions(
  callbacks: EditorCallbacks,
  options: EditorCreateOptions = {},
): Extension[] {
  const parts = extensionParts(callbacks, options);
  return [...parts.before, ...compartmentExtensions(), ...parts.after];
}

/**
 * Builds the complete state of one document in a single synchronous step:
 * document, path, compartment contents from the current settings, restored
 * selection and the primed syntax tree. createEditor and the file switch share
 * it, so a switch is one setState of a finished state — no post-setState
 * transaction reconfigures compartments, moves the caret or rebuilds
 * decorations, and no async round-trip sits between the switch and its final
 * frame.
 */
function documentState(
  parts: ExtensionParts,
  doc: string,
  docPath: string | null,
  selection?: EditorSelection,
): EditorState {
  const state = EditorState.create({
    doc,
    ...(selection ? { selection } : {}),
    extensions: [
      ...parts.before,
      ...compartmentExtensions(),
      ...parts.after,
      initialDocPath.of(docPath),
    ],
  });
  // The tree is primed before the state enters the view: decorations built on
  // the state's first layout already see the parsed tree instead of an empty
  // shell (the root cause of "switching files renders nothing until the cursor
  // moves"). `state.update({})` adopts the synchronously advanced parse into
  // the language field without going through a view transaction.
  ensureSyntaxTree(state, state.doc.length, 50);
  return state.update({}).state;
}

export function createEditor(
  parent: HTMLElement,
  doc: string,
  callbacks: EditorCallbacks,
  options: EditorCreateOptions = {},
): EditorView {
  const parts = extensionParts(callbacks, options);
  const view = new EditorView({
    state: documentState(parts, doc, options.docPath ?? null),
    parent,
  });
  partsByView.set(view, parts);
  installMathMotionClamp(view);
  return view;
}

/**
 * Replaces the document (file switch) while keeping extension config: the new
 * state is born configured for the current settings and this file, with the
 * given selection already in place.
 * `docPath` is the file the doc came from — image references resolve against
 * its directory (see livePreview.ts).
 */
export function loadDocument(
  view: EditorView,
  doc: string,
  docPath: string | null = null,
  selection?: EditorSelection,
) {
  const parts = partsByView.get(view);
  if (!parts) return;
  view.setState(documentState(parts, doc, docPath, selection));
}

/** Reloads fresh disk content (external edit) while keeping the cursor and
 *  scroll position as far as the new document allows. */
export function reloadDocument(view: EditorView, doc: string, docPath: string | null = null) {
  const parts = partsByView.get(view);
  if (!parts) return;
  const ranges = view.state.selection.ranges;
  const scrollTop = view.scrollDOM.scrollTop;
  const max = doc.length;
  const selection = EditorSelection.create(
    ranges.map((r) => EditorSelection.range(Math.min(r.anchor, max), Math.min(r.head, max))),
  );
  view.setState(documentState(parts, doc, docPath, selection));
  view.scrollDOM.scrollTop = Math.min(scrollTop, view.scrollDOM.scrollHeight);
}

export function reconfigureVim(view: EditorView, enabled: boolean, mappings: VimMapping[]) {
  view.dispatch({
    effects: [
      vimCompartment.reconfigure(enabled ? vimExtensions() : []),
      vimCommandMapCompartment.reconfigure(enabled ? commandMappingKeymap(mappings) : []),
    ],
  });
}

export function reconfigureTypewriter(view: EditorView, enabled: boolean) {
  // Position and toggle come from the same setting: the plugin computes the
  // top/bottom whitespace proportionally, so a position change must rebuild
  // the extension (the compartment rebuild re-lays the whitespace and pushes
  // the caret back to the new height at once, so dragging the slider previews
  // it live).
  const position = useAppStore.getState().settings.typewriterPosition;
  view.dispatch({
    effects: typewriterCompartment.reconfigure(enabled ? typewriterExtension(position) : []),
  });
}

export function reconfigureLivePreview(view: EditorView, enabled: boolean) {
  view.dispatch({
    effects: livePreviewCompartment.reconfigure(enabled ? livePreviewExtension() : []),
  });
}

/**
 * Read-only is a mode of the pane, not of the document: the side notes column
 * of the two `mainColumn` layouts scrolls and selects with the wheel but
 * cannot take the caret (see notesColumnEditable). CodeMirror's own facet is
 * the switch — the document, the history and the scroll position stay as they
 * are, and flipping back makes the pane typable again with its caret intact.
 */
export function reconfigureEditable(view: EditorView, editable: boolean) {
  view.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(editable)) });
}
