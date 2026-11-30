import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { codeApi, termApi, type TermCreatedEvent, type TermExitEvent } from "./api";
import { ancestorDirs, applyEntries } from "./tree";
import { disposeAllTerminals, disposeTerminal, ensureTerminalOutputListener } from "./term/session";
import { closeTab as closeTermTab, nextTitle, type TermTab } from "./term/tabs";
import { useAppStore } from "@/state/appStore";
import { isMarkdownPath } from "@/lib/path";
import { activeCodeEditor } from "./editor/registry";
import { cmToLspPosition } from "./editor/positions";
import { popNavBack, pushNavBack, sameLocation, type CodeLocation } from "./navHistory";
import type {
  CodeEntry,
  CodeFile,
  CodeProjectInfo,
  GitStatus,
  LspDiagnostic,
  LspPosition,
  ServerConfig,
} from "./types";

/**
 * State of the code project.
 *
 * **Single writer**: every change goes through an action of this store and
 * components only read. That keeps "file tree / tabs / editor content / git
 * status" from each holding a copy, which would allow a split state where the
 * tree changed but the editor did not.
 *
 * The buffers (tabs + contents) live here, not in CodeMirror: the CodeMirror
 * instance comes and goes with the component, so state cannot live there (the
 * content would be gone after switching away and back).
 */

/**
 * The project ref the rest of the app reads (`appStore.codeProject`: the
 * agent panel's scope, the persisted config). The code store is the single
 * owner of "which project is open"; this projection is written only here,
 * inside the mutators, so a startup restore or a close can never leave the
 * two disagreeing (the bug class this closes: the agent panel saw no project
 * and stayed empty while the pane clearly had one).
 */
function syncProjectRef(info: CodeProjectInfo | null): void {
  useAppStore.getState().setCodeProject(info ? { path: info.root, title: info.name } : null);
}

/**
 * What each language server already holds: `root\0path` → the text the server
 * acknowledged. It exists because the code editor's didChange is **debounced**
 * (300ms, to keep the server from re-checking on every keystroke) while
 * completion requests are not: a request that outruns the push is answered
 * against the older document, and ty clamps the position into it — measured
 * on `torch.on`, it returned the module-scope keyword/builtin list instead of
 * `torch`'s members. Every path that hands text to a server goes through
 * `syncLspDocument`, so this record is the single truth about "what the
 * server can answer from".
 *
 * It is a cache of another process's state: anything that may have replaced
 * that process (a start, a stop, a project switch) drops it. Sending a
 * didChange twice costs one message; trusting a stale entry shows the user a
 * wrong completion list.
 */
const lspDocs = new Map<string, { language: string; text: string }>();

function lspDocKey(root: string, path: string): string {
  return `${root}\u0000${path}`;
}

/** Drop the records of one language (its server was started, stopped or died). */
function clearLspDocsOf(language: string): void {
  for (const [key, record] of [...lspDocs]) {
    if (record.language === language) lspDocs.delete(key);
  }
}

export interface OpenFile {
  path: string;
  /** Content as opened (used to compute "is it modified"). */
  saved: string;
  /** Current content (differs from `saved` while there are unsaved changes). */
  content: string;
  languageId: string;
  binary: boolean;
  size: number;
  /**
   * Indentation unit (guessed once from the content on open, then fixed):
   * `"  "` / `"\t"` and the like.
   *
   * Guessing again after opening would chain "content changes → indent
   * changes → editor rebuilt → undo stack gone"; guessing once and pinning it
   * is more stable.
   */
  indentUnit: string;
  /** Display width of a tab (the indent width for space indentation, tabs count as 4). */
  tabSize: number;
  /**
   * Outside the project root, therefore **read-only**: a jump lands in a
   * declaration file bnote may read but must not write (the backend's write
   * path stays inside the root). Derived from the backend's answer on open and
   * never recomputed — the path itself already says where the file lives.
   */
  external: boolean;
}

export interface CodeState {
  /** The currently open project (null = no project open). */
  project: CodeProjectInfo | null;
  /**
   * Open tabs. The key is the path handed back by the backend: project-relative
   * inside the project, absolute for a file outside it (opened by a jump and
   * read-only, see `OpenFile.external`).
   */
  tabs: string[];
  /** The current tab. */
  activePath: string | null;
  /** Path → open file. */
  files: Record<string, OpenFile>;
  /** Path → diagnostics. */
  diagnostics: Record<string, LspDiagnostic[]>;
  /** Git status. */
  git: GitStatus | null;
  /** Language → "running". */
  lspStates: Record<string, string>;
  /** Language server log (the most recent entries). */
  lspLog: { language: string; level: number; message: string }[];
  /** Whether the file tree drawer is open. */
  treeOpen: boolean;
  /**
   * The set of expanded directory paths in the file tree. **An empty set
   * means top level only** (no folder is expanded by default); it survives
   * closing and reopening the drawer and a rescan, and is only cleared when
   * the project changes.
   */
  expandedDirs: Set<string>;
  /**
   * A "hand the focus to the file tree" request (a null path means the first
   * row).
   *
   * A request instead of the command layer touching the DOM directly: the
   * drawer may not be mounted yet, and the file tree is virtual-scrolled — the
   * target row has to be expanded and scrolled into the window before there is
   * an element to focus. FileTree clears it after consuming it once, so
   * closing and reopening the drawer does not steal focus again.
   */
  treeFocus: { path: string | null; seq: number } | null;
  /**
   * Bumped by an **explicit open** gesture (Enter in the tree, double-click,
   * quick open): the editor must take the keyboard once the file is in place.
   *
   * A request instead of the caller focusing the view itself: the new file's
   * `EditorState` is swapped in by an effect after the state update, and an
   * image tab has no editor at all — only the editor knows when there is a
   * view to focus. 0 = nothing asked for.
   */
  editorFocus: number;
  /** Whether the problems panel is open. */
  problemsOpen: boolean;
  /** Whether the diff pane (the change list) is open instead of the editor. */
  diffOpen: boolean;
  /** Whether the diff pane shows the staged side. */
  diffStaged: boolean;
  /**
   * Whether a markdown tab shows the **rendered** document instead of its
   * source (path → rendered). Only markdown paths have entries, seeded on open
   * from `settings.codeMarkdownPreview`; the per-tab toggle writes here and the
   * entry dies with the tab.
   */
  markdownPreview: Record<string, boolean>;
  /**
   * The file whose patch the diff pane has open (null = every row collapsed).
   * Shared with the tree's change view: a row there opens exactly that file's
   * patch, and the row keeps showing as the selected one.
   */
  diffFile: string | null;
  /**
   * Bumped whenever the git status is re-read. The diff pane's per-file cache
   * is keyed on it, so a save (or a stage) refreshes the diffs on screen
   * instead of leaving a stale patch from before the edit.
   */
  gitRev: number;
  /**
   * A pending jump request: target file + target position (LSP coordinates).
   *
   * LSP coordinates rather than a document offset: the target file may not be
   * open yet, so its document offset does not exist at this point. The editor
   * converts the coordinates into an offset before placing the caret.
   */
  jump: { path: string; position: LspPosition } | null;
  /** The reference list (the result of a "jump to references" query). */
  references:
    | {
        path: string;
        position: LspPosition;
        external: boolean;
      }[]
    | null;
  /**
   * Where the recent jumps started (the most recent last). "Go back" pops it,
   * so it is the only writer — a jump that bypassed `navigateTo` would leave a
   * hole in the history.
   */
  navBack: CodeLocation[];
  /** Whether the terminal drawer (bottom of the code pane) is open. */
  termOpen: boolean;
  /** One tab per live shell; the PTY itself lives in Rust. */
  terminals: TermTab[];
  /** The tab whose emulator is mounted in the drawer body. */
  activeTermId: number | null;

  openProject: (root: string) => Promise<void>;
  closeProject: () => Promise<void>;
  rescan: () => Promise<void>;
  /**
   * Applies a delta the project watcher reported (a file created, edited or
   * deleted outside the app — the agent, a shell, `git checkout`).
   */
  applyTreeDelta: (delta: { added: CodeEntry[]; removed: string[] }) => void;
  /**
   * Loads one level of a lazy tree row (an ignore-hidden directory, see
   * `CodeEntry.lazy`). Called when the row is expanded; a merge that finds
   * nothing new leaves the entry array alone, so the tree is not refolded.
   */
  loadTreeDir: (path: string) => Promise<void>;
  /**
   * Re-reads the git status after a short quiet period: one agent turn writes
   * several files, and `git status` after each of them would be the same
   * answer paid several times.
   */
  scheduleGitRefresh: () => void;
  /**
   * Opens a file in the editor. `focus` marks an explicit open gesture: the
   * editor takes the keyboard as soon as the file is in place (browsing the
   * tree with the arrows only previews the file and keeps the keys in the tree).
   */
  openFile: (path: string, options?: { focus?: boolean }) => Promise<void>;
  closeTab: (path: string) => void;
  setActiveTab: (path: string) => void;
  /** Flip the active markdown file between source and rendered. */
  toggleMarkdownPreview: () => void;
  updateContent: (path: string, content: string) => void;
  saveFile: (path: string) => Promise<void>;
  refreshGit: () => Promise<void>;
  setDiagnostics: (path: string, diagnostics: LspDiagnostic[]) => void;
  setLspState: (language: string, state: string) => void;
  appendLspLog: (language: string, level: number, message: string) => void;
  ensureLsp: (language: string, path: string, overrides?: ServerConfig) => Promise<boolean>;
  /**
   * Push a document to its language server unless the server already holds
   * that text. The one owner of "what the server knows": the debounced
   * diagnostics push, the file open and the completion source all go through
   * here, so a request can never be answered from older text.
   */
  syncLspDocument: (root: string, path: string, text: string) => Promise<void>;
  setTreeOpen: (open: boolean) => void;
  /** Toggle the expanded state of a directory. */
  toggleDir: (path: string) => void;
  /** Ask for the focus to move to the file tree (null = the first row). */
  requestTreeFocus: (path: string | null) => void;
  /** Consume the focus request (exactly once). */
  clearTreeFocus: () => void;
  /** Expand to a file: open every one of its ancestor directories. */
  expandTo: (path: string) => void;
  setProblemsOpen: (open: boolean) => void;
  /** Show or hide the diff pane; `staged` also picks the side. */
  setDiff: (open: boolean, staged?: boolean) => void;
  /** Open one file's patch in the diff pane (null collapses every row). */
  setDiffFile: (path: string | null) => void;
  toggleDiffStaged: () => void;
  /**
   * The single entry point of a jump: record where the caret is now, open the
   * target, then place the caret there. Every jump goes through it so "go back"
   * can always return to the origin.
   */
  navigateTo: (path: string, position: LspPosition) => Promise<void>;
  /** Jump back to the origin of the last jump (false when the history is empty or the target cannot be opened). */
  goBack: () => Promise<boolean>;
  /** Consume the jump request (exactly once). */
  clearJump: () => void;
  /** Set the reference list. */
  setReferences: (
    refs: { path: string; position: LspPosition; external: boolean }[] | null,
  ) => void;
  /** Replace the file content directly (re-read from disk after a rename). */
  replaceContent: (path: string, content: string) => void;
  /**
   * Open the drawer, spawning a shell when it has no live tab left.
   *
   * One action for the shortcut and the toolbar button: "show the terminal"
   * and "give me a shell" are the same request from the user's side.
   */
  openTerminal: () => Promise<void>;
  /** Spawn an additional shell and make it the active tab (the `+`). */
  spawnTerminal: () => Promise<void>;
  /** Kill one shell and drop its tab (the panel closes when the last one goes). */
  closeTerminal: (id: number) => Promise<void>;
  setActiveTerminal: (id: number) => void;
  setTermOpen: (open: boolean) => void;
  /** The shell process ended on its own (`term-exit`). */
  markTermExited: (id: number) => void;
  /**
   * The agent opened a terminal through its `Terminal` tool (`term-created`):
   * adopt it as a tab so the shell it drives is visible and typeable.
   */
  attachTerminal: (id: number, title: string) => void;
  /** Replace the active shell with a fresh one at the project root. */
  restartTerminal: () => Promise<void>;
}

/** How many language server log entries to keep (so a long session cannot eat all the memory). */
const LOG_LIMIT = 200;

/** How many columns a tab occupies (the tabSize when the indent unit is "\t"). */
const TAB_DISPLAY_WIDTH = 4;

/**
 * Request sequence number of `openFile`: when two files are clicked in a row,
 * only the last one counts.
 *
 * Module-level rather than state: it does not drive rendering, it is only a
 * gate that discards a stale disk read.
 */
let openSeq = 0;

/**
 * Sequence number of the file tree focus request. Pressing the shortcut again
 * for the same path has to relocate it (the user may have moved the focus
 * away), so every request increments the counter and consumers trigger on the
 * object/sequence number.
 */
let treeFocusSeq = 0;

/**
 * The `term-exit` subscription is app-wide, so it is installed once on the
 * first shell instead of per terminal tab.
 */
let termExitListening = false;

/** How long the watcher's file events settle before the git status is re-read. */
const GIT_REFRESH_DELAY_MS = 300;

/**
 * Pending debounce of the watcher-driven git refresh. Module-level like the
 * sequence gates: it drives no rendering, it only coalesces the events one
 * agent turn produces.
 */
let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Lazy tree rows whose level is being fetched, keyed by `root\0path`. The
 * tree can be expanded right after opening the project, and two clicks on the
 * same chevron must not read the directory twice.
 */
const treeDirLoads = new Set<string>();

/**
 * Re-reads every expanded lazy row after the tree was replaced by a fresh
 * scan: the fold state survives, but the loaded levels do not, and an expanded
 * `node_modules` would render as an empty folder until it is toggled twice.
 */
function reloadLazyDirs(get: () => CodeState): void {
  const state = get();
  for (const dir of state.expandedDirs) {
    const entry = state.project?.tree.entries.find((e) => e.path === dir);
    if (entry?.isDir && entry.lazy) void state.loadTreeDir(dir);
  }
}

function ensureTermExitListener(): void {
  if (termExitListening) return;
  termExitListening = true;
  void listen<TermExitEvent>("term-exit", (event) => {
    useCodeStore.getState().markTermExited(event.payload.termId);
  }).catch((e) => {
    termExitListening = false;
    console.warn("[term] cannot subscribe to term-exit", e);
  });
}

/** The `term-created` subscription, installed once with the exit watcher. */
let termCreatedListening = false;

/**
 * A terminal the agent opened becomes a tab of the open project.
 *
 * Output is subscribed first: the shell prints its prompt immediately, and the
 * tab is mounted a frame later — without the listener the first bytes would be
 * lost. The drawer opens so the user sees the shell the agent is driving.
 */
function ensureTermCreatedListener(): void {
  ensureTermExitListener();
  if (termCreatedListening) return;
  termCreatedListening = true;
  void listen<TermCreatedEvent>("term-created", (event) => {
    void ensureTerminalOutputListener().then(() => {
      useCodeStore.getState().attachTerminal(event.payload.termId, event.payload.title);
    });
  }).catch((e) => {
    termCreatedListening = false;
    console.warn("[term] cannot subscribe to term-created", e);
  });
}

/**
 * Kill every shell and drop the emulators: a shell is scoped to the project
 * root, so switching or closing the project ends them (the same rule as the
 * language servers).
 */
async function closeAllTerminals(): Promise<void> {
  disposeAllTerminals();
  await termApi.closeAll().catch((e) => console.warn("[term] close_all failed", e));
}

/**
 * Guess the indent unit from the content (the first indented line among the
 * first few lines).
 *
 * Returns **what actually gets written into the text**: a tab-indented file
 * returns `"\t"`, a space-indented file returns the matching number of
 * spaces. It feeds two places: `indentUnit` (what Enter / Tab really insert)
 * and `tabSize` (how wide one tab draws). A width without a unit would make
 * Enter insert 2 spaces in a 4-space project, mixing two indent styles in one
 * file.
 */
export function detectIndent(content: string): string {
  const lines = content.split("\n").slice(0, 200);
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    if (indent.length === 0) continue;
    if (indent.includes("\t")) return "\t"; // Tab indentation: one tab per level
    return " ".repeat(Math.min(indent.length, 8));
  }
  return "  ";
}

export const useCodeStore = create<CodeState>((set, get) => ({
  project: null,
  tabs: [],
  activePath: null,
  files: {},
  diagnostics: {},
  git: null,
  lspStates: {},
  lspLog: [],
  treeOpen: false,
  expandedDirs: new Set<string>(),
  treeFocus: null,
  editorFocus: 0,
  problemsOpen: false,
  diffOpen: false,
  diffStaged: false,
  diffFile: null,
  markdownPreview: {},
  gitRev: 0,
  jump: null,
  references: null,
  navBack: [],
  termOpen: false,
  terminals: [],
  activeTermId: null,

  async openProject(root) {
    // A terminal the agent opens must find a drawer to land in, even if the
    // user never opened one this session.
    ensureTermCreatedListener();
    const info = await codeApi.openProject(root);
    // Opening is where servers are (re)started per root, and a fresh process
    // holds no documents: the cache of "what the server knows" starts empty.
    lspDocs.clear();
    const previous = get().project;
    // Reopening the same project (picked the current project from the history
    // menu): swap in a fresh file tree and **leave the tabs and buffers
    // alone**. Taking the reset path below would throw away the unsaved
    // changes and the undo stacks with them.
    if (previous && previous.root === info.root) {
      set({ project: info });
      syncProjectRef(info);
      reloadLazyDirs(get);
      return;
    }
    // Switching project = switching the sandbox boundary. Language servers
    // started for the old project have to be stopped: they live by their root
    // path, and leaving them running is a set of orphan processes (each
    // holding its own file tree).
    if (previous) await codeApi.lspStop(previous.root).catch(() => {});
    // Shells are scoped to the project root for the same reason.
    if (previous) await closeAllTerminals();
    // The buffers are cleared together with the project: flush the modified
    // files to disk first, otherwise they are lost (the same discipline as
    // closing the project).
    for (const path of Object.keys(get().files)) {
      if (isDirty(get(), path)) await get().saveFile(path);
    }
    set({
      project: info,
      tabs: [],
      activePath: null,
      files: {},
      diagnostics: {},
      git: null,
      lspStates: {},
      lspLog: [],
      // Opening a project shows the file tree (it is where the work starts),
      // with no folder expanded: the top level only, so a deep repository does
      // not dump hundreds of rows the user has to scroll past.
      treeOpen: true,
      expandedDirs: new Set<string>(),
      treeFocus: null,
      editorFocus: 0,
      problemsOpen: false,
      diffOpen: false,
      diffStaged: false,
      diffFile: null,
      markdownPreview: {},
      gitRev: 0,
      jump: null,
      references: null,
      navBack: [],
      termOpen: false,
      terminals: [],
      activeTermId: null,
    });
    syncProjectRef(info);
    await get().refreshGit();
  },

  async closeProject() {
    // The servers stop with the project: nothing is known to be held anymore.
    lspDocs.clear();
    // Flush every modified file to disk before closing the project (the
    // buffers are cleared together with the project).
    for (const path of Object.keys(get().files)) {
      if (isDirty(get(), path)) await get().saveFile(path);
    }
    const root = get().project?.root;
    if (root) {
      // Language servers are started per project: closing the project stops
      // them, leaving no orphan processes.
      await codeApi.lspStop(root).catch(() => {});
    }
    await closeAllTerminals();
    set({
      project: null,
      tabs: [],
      activePath: null,
      files: {},
      diagnostics: {},
      git: null,
      lspStates: {},
      lspLog: [],
      treeOpen: false,
      expandedDirs: new Set<string>(),
      treeFocus: null,
      editorFocus: 0,
      problemsOpen: false,
      diffOpen: false,
      diffFile: null,
      markdownPreview: {},
      jump: null,
      references: null,
      navBack: [],
      termOpen: false,
      terminals: [],
      activeTermId: null,
    });
    syncProjectRef(null);
  },

  async rescan() {
    const root = get().project?.root;
    if (!root) return;
    const tree = await codeApi.rescan(root);
    const project = get().project;
    if (!project) return;
    set({ project: { ...project, tree } });
    // A fresh scan keeps the fold state but drops every lazily loaded level:
    // an expanded stub would look empty until it is toggled twice.
    reloadLazyDirs(get);
    // Files created or deleted outside also change the git status (new
    // untracked, deleted), so refresh it while we are here.
    await get().refreshGit();
  },

  applyTreeDelta(delta) {
    const project = get().project;
    if (!project) return;
    const entries = applyEntries(project.tree.entries, delta);
    // Same reference = nothing visible moved (a modified file, or an event the
    // last rescan already contained): leave the tree alone, the fold in the
    // file tree is memoized on that reference.
    if (entries !== project.tree.entries) {
      set({ project: { ...project, tree: { ...project.tree, entries } } });
    }
    // Even a pure content change moves the git status (and the diff pane).
    get().scheduleGitRefresh();
  },

  async loadTreeDir(path) {
    const project = get().project;
    if (!project) return;
    const root = project.root;
    const key = `${root}\u0000${path}`;
    if (treeDirLoads.has(key)) return;
    treeDirLoads.add(key);
    try {
      const added = await codeApi.listDir(root, path).catch((): CodeEntry[] => []);
      // The project may have changed while the level was read: its entries do
      // not belong to the tree on screen.
      const live = get().project;
      if (!live || live.root !== root) return;
      const merged = applyEntries(live.tree.entries, { added, removed: [] });
      // The row is no longer a stub, so the next expand does not read again.
      // Only on success: a failed read keeps the lazy mark and retries.
      const entries =
        added.length === 0
          ? merged
          : merged.map((e) => (e.path === path ? { ...e, lazy: false } : e));
      if (entries !== live.tree.entries) {
        set({ project: { ...live, tree: { ...live.tree, entries } } });
      }
    } finally {
      treeDirLoads.delete(key);
    }
  },

  scheduleGitRefresh() {
    if (gitRefreshTimer !== null) clearTimeout(gitRefreshTimer);
    gitRefreshTimer = setTimeout(() => {
      gitRefreshTimer = null;
      void useCodeStore.getState().refreshGit();
    }, GIT_REFRESH_DELAY_MS);
  },

  async openFile(path, options) {
    const root = get().project?.root;
    if (!root) return;
    // Choosing a file is a request to see that file: the diff pane is left
    // first, whichever way the file was chosen (tree, quick open, jump).
    const existing = get().files[path];
    if (existing) {
      // Already open: just switch to it, do not re-read from disk (that would
      // wipe the unsaved changes).
      set((s) => ({
        tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path],
        activePath: path,
        diffOpen: false,
        editorFocus: options?.focus ? s.editorFocus + 1 : s.editorFocus,
      }));
      return;
    }
    // Two files clicked in a row race on the disk read: only the result of the
    // last request counts. Without the sequence check, the earlier read that
    // arrives a moment later would pull the caret back to the old file.
    const seq = ++openSeq;
    let file: CodeFile;
    try {
      file = await codeApi.readFile(root, path);
    } catch (e) {
      useAppStore.getState().showToast(`打开 ${path} 失败: ${String(e)}`);
      return;
    }
    if (seq !== openSeq) return;
    const indentUnit = detectIndent(file.content);
    // A markdown file starts in the mode the setting names; the toggle then
    // belongs to this tab and survives switching away and back.
    const previewMarkdown = isMarkdownPath(path)
      ? useAppStore.getState().settings.codeMarkdownPreview
      : false;
    set((s) => ({
      tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path],
      activePath: path,
      diffOpen: false,
      editorFocus: options?.focus ? s.editorFocus + 1 : s.editorFocus,
      markdownPreview: isMarkdownPath(path)
        ? { ...s.markdownPreview, [path]: previewMarkdown }
        : s.markdownPreview,
      files: {
        ...s.files,
        [path]: {
          path,
          saved: file.content,
          content: file.content,
          languageId: file.languageId,
          binary: file.binary,
          size: file.size,
          indentUnit,
          tabSize: indentUnit === "\t" ? TAB_DISPLAY_WIDTH : indentUnit.length,
          external: file.external,
        },
      },
    }));
    // Once the language server is up, push the document to it so completion
    // and jumps work right away.
    if (!file.binary) void get().ensureLsp(file.languageId, file.path);
  },

  closeTab(path) {
    // Flush unsaved changes to disk first: the buffer disappears together
    // with the tab, so not saving loses them.
    if (isDirty(get(), path)) void get().saveFile(path);
    const root = get().project?.root;
    set((s) => {
      const tabs = s.tabs.filter((p) => p !== path);
      const files = { ...s.files };
      delete files[path];
      const markdownPreview = { ...s.markdownPreview };
      delete markdownPreview[path];
      const activePath = s.activePath === path ? (tabs[tabs.length - 1] ?? null) : s.activePath;
      return { tabs, files, markdownPreview, activePath };
    });
    // The document has to be closed on the server too: otherwise it keeps
    // pushing diagnostics for the closed file (a "ghost file" hanging in the
    // problems panel) and keeps holding that text.
    if (root) {
      lspDocs.delete(lspDocKey(root, path));
      void codeApi.lspClose(root, path).catch(() => {});
    }
  },

  setActiveTab(path) {
    set({ activePath: path, diffOpen: false });
  },

  toggleMarkdownPreview() {
    const { activePath, files, markdownPreview } = get();
    if (!activePath || !files[activePath] || !isMarkdownPath(activePath)) return;
    set({
      diffOpen: false,
      markdownPreview: {
        ...markdownPreview,
        [activePath]: markdownPreview[activePath] !== true,
      },
    });
  },

  updateContent(path, content) {
    set((s) => {
      const file = s.files[path];
      if (!file || file.content === content) return s;
      return { files: { ...s.files, [path]: { ...file, content } } };
    });
  },

  async saveFile(path) {
    const root = get().project?.root;
    const file = get().files[path];
    if (!root || !file) return;
    // A read-only external file has nothing to write (the editor does not let
    // it change) and the backend would refuse the write anyway.
    if (file.external) return;
    // The content of a binary or oversized file was never read (the content is
    // an empty string). Writing it back would blank the whole file — better
    // to do nothing at all.
    if (file.binary) return;
    try {
      await codeApi.writeFile(root, path, file.content);
    } catch (e) {
      useAppStore.getState().showToast(`保存 ${path} 失败: ${String(e)}`);
      return;
    }
    set((s) => {
      const current = s.files[path];
      if (!current) return s;
      return { files: { ...s.files, [path]: { ...current, saved: current.content } } };
    });
    await get().refreshGit();
  },

  async refreshGit() {
    const root = get().project?.root;
    if (!root) return;
    try {
      const git = await codeApi.gitStatus(root);
      set((s) => ({ git, gitRev: s.gitRev + 1 }));
    } catch {
      set((s) => ({ git: null, gitRev: s.gitRev + 1 }));
    }
  },

  setDiagnostics(path, diagnostics) {
    set((s) => ({ diagnostics: { ...s.diagnostics, [path]: diagnostics } }));
  },

  setLspState(language, state) {
    // Anything but "running" means the process is gone or on its way out, and
    // a new one holds no documents: drop what was recorded for it.
    if (state !== "running") clearLspDocsOf(language);
    set((s) => ({ lspStates: { ...s.lspStates, [language]: state } }));
  },

  appendLspLog(language, level, message) {
    set((s) => ({
      lspLog: [...s.lspLog, { language, level, message }].slice(-LOG_LIMIT),
    }));
  },

  async ensureLsp(language, path, overrides) {
    const root = get().project?.root;
    if (!root || !language || language === "plaintext") return false;
    // No "already running" shortcut: with one server per workspace (Python:
    // per subproject) `path` decides which instance this file needs, and the
    // backend's `ensure` returns the live one without spawning anything. The
    // front end does not know the workspace rule, so it must not decide here.
    //
    // A server that failed to start once (not installed on this machine) is
    // not retried: every file open would spawn a process and wait out a
    // handshake timeout, which feels terrible. To retry, reopen the project
    // (or fix the server path in the settings and reopen it).
    if (get().lspStates[language] === "off") return false;
    // Where the override comes from: an explicit one from the caller wins,
    // otherwise the global layer from the settings (a project-local
    // `.bnote/lsp.json` overrides that again on the backend, with the
    // highest priority).
    const global = useAppStore.getState().settings.codeLspServers?.[language];
    const override =
      overrides ?? (global ? { command: global.command, args: global.args ?? [] } : undefined);
    try {
      await codeApi.lspStart(root, language, path, override);
      get().setLspState(language, "running");
      // Files already in the editor need a didOpen to make the server aware of
      // the document. The backend routes each one to the server of its own
      // workspace and drops the ones that belong elsewhere (they get their
      // didOpen when their own workspace starts).
      const s = get();
      for (const file of Object.values(s.files)) {
        if (file.languageId === language) {
          await get().syncLspDocument(root, file.path, file.content);
        }
      }
      return true;
    } catch {
      get().setLspState(language, "off");
      return false;
    }
  },

  async syncLspDocument(root, path, text) {
    const key = lspDocKey(root, path);
    if (lspDocs.get(key)?.text === text) return;
    const language = get().files[path]?.languageId ?? "";
    // `false` means the document's workspace has no live server: nothing was
    // sent, so nothing may be recorded and the next call has to try again.
    const sent = await codeApi.lspSync(root, path, text).catch(() => false);
    if (sent) lspDocs.set(key, { language, text });
  },

  setTreeOpen(open) {
    set({ treeOpen: open });
  },

  toggleDir(path) {
    const expanded = get().expandedDirs.has(path);
    set((s) => {
      const next = new Set(s.expandedDirs);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { expandedDirs: next };
    });
    // Expanding an ignore-hidden row reads its one level on demand: the scan
    // never walked it (a `node_modules` is most of a repository).
    if (expanded) return;
    const entry = get().project?.tree.entries.find((e) => e.path === path);
    if (entry?.isDir && entry.lazy) void get().loadTreeDir(path);
  },

  requestTreeFocus(path) {
    treeFocusSeq += 1;
    set({ treeFocus: { path, seq: treeFocusSeq } });
  },

  clearTreeFocus() {
    set({ treeFocus: null });
  },

  expandTo(path) {
    const dirs = ancestorDirs(path);
    if (dirs.length === 0) return;
    const entries = get().project?.tree.entries ?? [];
    set((s) => {
      const next = new Set(s.expandedDirs);
      let changed = false;
      for (const dir of dirs) {
        if (!next.has(dir)) {
          next.add(dir);
          changed = true;
        }
      }
      return changed ? { expandedDirs: next } : s;
    });
    // Revealing a file under an ignore-hidden directory expands the stub; the
    // level is read the same way a click does.
    for (const dir of dirs) {
      const entry = entries.find((e) => e.path === dir);
      if (entry?.isDir && entry.lazy) void get().loadTreeDir(dir);
    }
  },

  setProblemsOpen(open) {
    set({ problemsOpen: open });
  },

  setDiff(open, staged) {
    set((s) => ({
      diffOpen: open,
      diffStaged: staged ?? s.diffStaged,
      // The change view lists the diff's own files, so the column holding it
      // has to be on screen; opening the pane opens the column, closing the
      // pane leaves the column where the user put it.
      treeOpen: open ? true : s.treeOpen,
    }));
  },

  setDiffFile(path) {
    set({ diffFile: path });
  },

  toggleDiffStaged() {
    set((s) => ({ diffStaged: !s.diffStaged }));
  },

  async navigateTo(path, position) {
    // Read the origin before openFile: it changes activePath, and the editor
    // handle only follows on the next render pass.
    const handle = activeCodeEditor();
    const origin: CodeLocation | null = handle
      ? {
          path: handle.path,
          position: cmToLspPosition(handle.view.state.doc, handle.view.state.selection.main.head),
        }
      : null;
    if (origin && origin.path === path && sameLocation(origin, { path, position })) return;
    await get().openFile(path);
    // openFile reports its own failure; activePath proves the target opened.
    if (get().activePath !== path) return;
    if (origin) set((s) => ({ navBack: pushNavBack(s.navBack, origin) }));
    set({ jump: { path, position } });
  },

  async goBack() {
    const before = get().navBack;
    const { target, rest } = popNavBack(before);
    if (!target) {
      useAppStore.getState().showToast("没有可返回的位置");
      return false;
    }
    await get().openFile(target.path);
    // The origin only leaves the history once it is reachable again; a failed
    // open keeps it, so the next press retries instead of losing the place.
    if (get().activePath !== target.path) return false;
    // A jump that ran during the open owns the newer history: popping the old
    // entry would drop a place the user can still reach.
    if (get().navBack !== before) return false;
    set({ navBack: rest, jump: target });
    return true;
  },

  clearJump() {
    set({ jump: null });
  },

  setReferences(refs) {
    set({ references: refs });
  },

  replaceContent(path, content) {
    set((s) => {
      const file = s.files[path];
      if (!file) return s;
      return {
        files: { ...s.files, [path]: { ...file, content, saved: content } },
      };
    });
  },

  async openTerminal() {
    const { project, terminals, activeTermId } = get();
    if (!project) return;
    // A live shell exists: "open the terminal" only reveals the drawer, it
    // does not spawn another one.
    const live = terminals.find((tab) => !tab.exited);
    if (live) {
      set({
        termOpen: true,
        activeTermId: terminals.some((tab) => tab.id === activeTermId && !tab.exited)
          ? activeTermId
          : live.id,
      });
      return;
    }
    await get().spawnTerminal();
  },

  async spawnTerminal() {
    const { project } = get();
    if (!project) return;
    ensureTermExitListener();
    // Subscribe before spawning: the shell prints its prompt immediately and a
    // listener installed after `term_open` would swallow it.
    await ensureTerminalOutputListener();
    // The initial grid is a guess; the drawer fits the real one right after
    // mounting and sends `term_resize`.
    const reply = await termApi.open(project.root, 80, 24).catch((e) => {
      useAppStore.getState().showToast(`打开终端失败: ${String(e)}`);
      return null;
    });
    if (!reply) return;
    set((s) => ({
      termOpen: true,
      terminals: [
        ...s.terminals,
        { id: reply.termId, title: nextTitle(s.terminals, reply.title), exited: false },
      ],
      activeTermId: reply.termId,
    }));
  },

  async closeTerminal(id) {
    const { terminals } = get();
    if (!terminals.some((tab) => tab.id === id)) return;
    const next = closeTermTab(terminals, get().activeTermId, id);
    set({
      terminals: next.tabs,
      activeTermId: next.activeId,
      // Closing the last shell closes the drawer: an empty drawer with no way
      // to get a shell back is a dead end (the toolbar button reopens it).
      ...(next.tabs.length === 0 ? { termOpen: false } : {}),
    });
    disposeTerminal(id);
    await termApi.close(id).catch((e) => console.warn("[term] close failed", e));
  },

  setActiveTerminal(id) {
    set({ activeTermId: id, termOpen: true });
  },

  setTermOpen(open) {
    const { terminals, activeTermId } = get();
    if (open) {
      // Opening an empty drawer must produce a shell, not an empty box.
      if (terminals.length === 0) {
        void get().openTerminal();
        return;
      }
      set({ termOpen: true, activeTermId: activeTermId ?? terminals[0].id });
      return;
    }
    set({ termOpen: false });
  },

  markTermExited(id) {
    set((s) => ({
      terminals: s.terminals.map((tab) => (tab.id === id ? { ...tab, exited: true } : tab)),
    }));
  },

  attachTerminal(id, title) {
    const { project, terminals } = get();
    // No project pane, no drawer: the shell still runs and the agent can use
    // it, the UI simply has nowhere to show it.
    if (!project) return;
    if (terminals.some((tab) => tab.id === id)) return;
    set((s) => ({
      termOpen: true,
      terminals: [...s.terminals, { id, title: nextTitle(s.terminals, title), exited: false }],
      activeTermId: id,
    }));
  },

  async restartTerminal() {
    const { activeTermId, terminals } = get();
    const current = terminals.find((tab) => tab.id === activeTermId);
    if (current) await get().closeTerminal(current.id);
    await get().spawnTerminal();
  },
}));

/** Whether this file has unsaved changes. */
export function isDirty(state: CodeState, path: string): boolean {
  const file = state.files[path];
  return !!file && file.content !== file.saved;
}
