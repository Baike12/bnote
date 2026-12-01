import { insertNewlineContinueMarkup } from "@codemirror/lang-markdown";
import { insertNewlineAndIndent, redo, undo } from "@codemirror/commands";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { createEditor, loadDocument, reconfigureTypewriter, reconfigureVim } from "@/editor/setup";
import { editorApi } from "@/editor/api";
import {
  cycleHeading,
  enterContinueListItem,
  insertCallout,
  insertCodeBlock,
  insertMathBlock,
  jumpHeaderTodos,
  toggleList,
  toggleTodo,
} from "@/editor/ops";
import { renumberHeadings } from "@/editor/numbering";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { currentVimMode, getCM, Vim } from "@/editor/vim/vim";
import { getContextAt, mathRegions } from "@/editor/context";
import { autoFraction } from "@/editor/snippets/autofraction";
import { tryAutoExpand } from "@/editor/snippets/extension";
import { snippetStore } from "@/editor/snippets/engine";
import { useAppStore } from "@/state/appStore";
import { api, agentApi } from "@/lib/tauri";
import * as actions from "@/app/actions";
import { useCodeStore } from "@/code/store";
import { DOC } from "./harnessDoc";

export const view = createEditor(document.getElementById("editor-host")!, DOC, {
  onDocChanged: () => {},
  onCursorMoved: () => {},
});
reconfigureVim(view, true, []);
editorApi.view = view; // Same as in App: the hooks and the guards work on a single editor instance
view.focus();

window.__view = view;
window.__cursor = () => {
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  return { line: line.number, col: head - line.from, pos: head };
};
window.__setCursor = (line: number, col: number) => {
  const l = view.state.doc.line(line);
  view.dispatch({ selection: { anchor: Math.min(l.from + col, l.to) } });
  view.focus();
};
window.__loadDoc = (text: string) => {
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  return view.state.doc.lines;
};
window.__toggleTodo = () => toggleTodo(view);
window.__cycleHeading = () => cycleHeading(view);
window.__toggleList = (kind) => toggleList(view, kind);
window.__setTypewriter = (on) => {
  useAppStore.getState().patchSettings({ typewriter: on });
  reconfigureTypewriter(view, on);
};
// The position setting goes through the same reconfigure: the plugin re-lays the top and bottom padding for the new ratio and re-centers immediately.
window.__setTypewriterPosition = (position) => {
  useAppStore.getState().patchSettings({ typewriterPosition: position });
  reconfigureTypewriter(view, useAppStore.getState().settings.typewriter);
};
// The real Enter key order (bnote list continuation -> lang-markdown continuation -> defaultKeymap), used to debug the continuation behavior.
const runEnterChain = () =>
  enterContinueListItem(view)
    ? "bnote"
    : insertNewlineContinueMarkup(view)
      ? "md"
      : (insertNewlineAndIndent(view), "default");
window.__enterAt = (text, line, col) => {
  window.__loadDoc(text);
  const l = view.state.doc.line(line);
  view.dispatch({ selection: { anchor: col < 0 ? l.to : Math.min(l.from + col, l.to) } });
  const which = runEnterChain();
  return { which, after: view.state.doc.toString() };
};
// Repeated Enter: the step-by-step fallback (same level -> parent -> ... -> the top level drops the marker) is only
// observable with repeated presses, a single __enterAt does not show it. steps holds the full document after each press.
window.__enterTimes = (text, line, col, times) => {
  window.__loadDoc(text);
  const l = view.state.doc.line(line);
  view.dispatch({ selection: { anchor: col < 0 ? l.to : Math.min(l.from + col, l.to) } });
  const which: string[] = [];
  const steps: string[] = [];
  const cursors: { line: number; col: number }[] = [];
  for (let i = 0; i < times; i++) {
    which.push(runEnterChain());
    steps.push(view.state.doc.toString());
    const c = window.__cursor();
    cursors.push({ line: c.line, col: c.col });
  }
  return { which, steps, cursors };
};
window.__loadFileDoc = (text, path = null) => {
  // path decides the base directory of relative image references (see editor/docPath.ts).
  loadDocument(view, text, path);
};
/** Set currentFile (commands keyed by file, such as the round-trip memory, need it set explicitly in the harness). */
window.__setCurrentFile = (path: string | null) => {
  useAppStore.setState({ currentFile: path });
};
window.__enterAfterLoad = (text, line, col) => {
  loadDocument(view, text);
  const l = view.state.doc.line(line);
  view.dispatch({ selection: { anchor: col < 0 ? l.to : Math.min(l.from + col, l.to) } });
  const which = runEnterChain();
  const cur = window.__cursor();
  return { which, after: view.state.doc.toString(), cursor: { line: cur.line, col: cur.col } };
};
window.__freshProbe = (text, pos) => {
  loadDocument(view, text);
  const tree = syntaxTree(view.state);
  return {
    activeNeg: markdownLanguage.isActiveAt(view.state, pos, -1),
    activePos: markdownLanguage.isActiveAt(view.state, pos, 1),
    treeLen: tree.length,
    docLen: view.state.doc.length,
    treeComplete: syntaxTreeAvailable(view.state, view.state.doc.length),
  };
};
window.__setAutoNumber = (on) => {
  useAppStore.getState().patchSettings({ autoNumberHeadings: on });
};
window.__renumber = () => renumberHeadings(view);
window.__undo = () => undo(view);
window.__redo = () => redo(view);
window.__jumpHeaderTodos = () => jumpHeaderTodos(view);
window.__insertCodeBlock = () => insertCodeBlock(view);
window.__insertCallout = () => insertCallout(view);
window.__insertMathBlock = () => insertMathBlock(view);
window.__setCodeBlockLang = (lang) => {
  useAppStore.getState().patchSettings({ codeBlockLang: lang });
};
window.__vimMode = () => currentVimMode(view);
window.__setVim = (on) => {
  useAppStore.getState().patchSettings({ vim: on });
  reconfigureVim(view, on, []);
};
/** A real Tab / Shift+Tab key: goes through the CM keymap (snippet session -> matrix -> tabout, three layers),
    returns the caret position and the document after each press, to check in the browser where the "jump out of the bracket" lands. */
window.__tab = (shift = false, times = 1) => {
  const heads: number[] = [];
  const docs: string[] = [];
  for (let i = 0; i < times; i++) {
    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: shift,
        bubbles: true,
        cancelable: true,
      }),
    );
    heads.push(view.state.selection.main.head);
    docs.push(view.state.doc.toString());
  }
  return { heads, docs };
};
/** Real typing (an input.type transaction, where the vim and non-vim input entries both converge):
    the closing-bracket jump-over listener goes through exactly this. Returns the document and the caret. */
window.__typeChar = (ch: string) => {
  const r = view.state.selection.main;
  view.dispatch({
    changes: { from: r.from, to: r.to, insert: ch },
    selection: { anchor: r.from + ch.length },
    userEvent: "input.type",
    scrollIntoView: true,
  });
  return { doc: view.state.doc.toString(), head: view.state.selection.main.head };
};
/** Feed a key sequence to the vim engine, exactly the path a real keydown takes
    (the wrapper's handleKey -> Vim.multiSelectHandleKey), returns the document/mode/bottom panel content. */
window.__vimKeys = (keys: string[]) => {
  const cm = getCM(view);
  if (!cm) throw new Error("vim engine not attached");
  for (const k of keys) Vim.multiSelectHandleKey(cm, k, "user");
  return {
    mode: currentVimMode(view),
    doc: view.state.doc.toString(),
    panel: document.querySelector(".cm-vim-panel")?.textContent ?? null,
  };
};

/** Call the engine's openNotification directly (the only exit of showConfirm), reproducing its element shape. */
window.__vimNotify = (text: string, durationMs = 1500) => {
  const cm = getCM(view);
  if (!cm) throw new Error("vim engine not attached");
  const pre = document.createElement("div");
  pre.className = "cm-vim-message";
  pre.textContent = text;
  cm.openNotification(pre, { bottom: true, duration: durationMs });
  return document.querySelector(".cm-vim-panel")?.textContent ?? null;
};

/** Profiling entry point: returns the module instances the page itself loaded. An injected script that uses a
 *  dynamic import gets a different instance split out by vite (the getCM WeakMap is empty), so it must be taken from here. */
window.__perfHooks = () => ({
  getCM,
  Vim,
  enterContinueListItem,
  insertNewlineContinueMarkup,
  insertNewlineAndIndent,
  mathRegions,
  getContextAt,
  autoFraction,
  tryAutoExpand,
  snippetStore,
});
/** Read/modify the application state directly (for debugging the sidebar flow). */
window.__store = useAppStore;
window.__codeStore = useCodeStore;
/** The application-level actions (openNote / openWikiLink / goBackLink...), driven along the real chain. */
window.__actions = actions;
/** The IPC layer (the fake vault intercepts exactly this) -- used for measurement/counting. */
window.__api = api;
/**
 * The agent's IPC methods, mutable: there is no backend behind the harness, so
 * a session / send / edit is stubbed here to drive the panel's own flow
 * (the same object the panel imports, so the stubs are what it calls).
 */
window.__agentApi = agentApi;

// Study materials own one directory (annotations + sessions). The fake vault
// has no backend to resolve it, so pin one fixed directory: the annotation
// persistence test writes to the same file the reader reads.
