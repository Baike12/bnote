import { vim, Vim, getCM } from "@replit/codemirror-vim";
import { EditorView } from "@codemirror/view";
import { Extension } from "@codemirror/state";
import { setSearchQuery, SearchQuery } from "@codemirror/search";
import {
  patchVimNotice,
  patchVimNewlineIndent,
  patchVimVerticalMotion,
  patchVimMarkerFind,
} from "./patches";
export { patchVimMarkerFind, setVimClipboardUnnamed } from "./patches";
export {
  visualLineNumbers,
  visualRangeSpans,
  visualSelectionDecos,
  vimVisualHighlight,
  activeLineDecos,
  vimActiveLine,
} from "./visual";
export {
  visualSelection,
  peekVimVisual,
  takeVimVisual,
  vimDrawsBlockCursor,
  currentVimMode,
} from "./selection";
export type { VisualSelection } from "./selection";
export {
  normalizeVimKey,
  commandMappingKeymap,
  lookupVimCommand,
  vimCapturesKey,
  vimKeyCaptureExtension,
  applyNativeMappings,
} from "./mappings";

// Re-exported for harness/debug access to the underlying engine singleton.
export { Vim, getCM };
export type RunCommand = (commandId: string) => void;

export let runCommandRef: RunCommand = () => {};

/** :w / :wq / :q … plus :Bnote <command-id> for any bnote command. */
export function registerVimExCommands(run: RunCommand) {
  runCommandRef = run;
  Vim.defineEx("write", "w", () => run("workspace.save-note"));
  Vim.defineEx("wq", "wq", () => {
    run("workspace.save-note");
    run("workspace.close-window");
  });
  Vim.defineEx("x", "x", () => {
    run("workspace.save-note");
    run("workspace.close-window");
  });
  Vim.defineEx("quit", "q", () => run("workspace.close-window"));
  Vim.defineEx("noh", "noh", (cm) => {
    const view = (cm as unknown as { cm6: EditorView }).cm6;
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "" })) });
  });
  Vim.defineEx("Bnote", "B", (_cm, params) => {
    const id = (params?.args ?? [])[0];
    if (id) run(id);
  });
}

export function vimModeExtension(): Extension {
  patchVimNewlineIndent();
  patchVimNotice();
  patchVimVerticalMotion();
  patchVimMarkerFind();
  return vim();
}

/* ---- Bottom messages: suppress the yank notice, turn every other message
   into "dismissed by any key".
   All engine messages go through showConfirm → openNotification (the only
   exit the adapter has):
   - every yank pops a 1.5s red "N lines yanked". In vim that line is governed
     by the report option; the engine implements no such switch and no option
     can turn it off, so it is dropped by content at this layer;
   - every other message (errors, :set echoes) only gets a 15s timer from the
     engine: it cannot be closed and you can only wait it out. Vim's feel is
     "the next command or key clears it", so close is hooked onto
     state.closeVimNotification — the engine's own key path
     (multiSelectHandleKey) calls it on the next keystroke. Long messages
     (the :reg output that needs Enter) are the engine's own business, and
     their behavior is unchanged. ---- */
