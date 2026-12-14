import type {
  CodeEntry,
  CodeProjectInfo,
  CodeTree,
  GitStatus,
  LspDiagnostic,
  LspPosition,
  ServerConfig,
} from "./types";
import type { TermTab } from "./term/tabs";
import type { CodeLocation } from "./navHistory";
import type { WebTab } from "./webTabs";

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
   * The file the tree's change view shows as selected (null = none). The tree
   * row and the diff pane's rows are two windows on the same change set; the
   * selection is what the tree highlights, while `diffCollapsed` decides which
   * rows are folded (every changed file is open by default).
   */
  diffFile: string | null;
  /**
   * A request to bring one changed file's patch to the top of the diff pane.
   *
   * Separate from `diffFile` because the two answer different questions: the
   * selection says *which* file the tree highlights, the request says *move
   * the view there now*. Only the request carries a `seq`, so naming the same
   * file again (after scrolling away) scrolls again instead of being
   * swallowed as an unchanged string.
   */
  diffTarget: { path: string; seq: number } | null;
  /**
   * The changed files the user folded in the diff pane. Rows are open unless
   * listed here, so a file the agent just touched shows its patch without a
   * click — the one-at-a-time accordion hid the rest of a change set.
   */
  diffCollapsed: ReadonlySet<string>;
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
  /**
   * Whether the content column shows the web pane (the browser) instead of
   * the code pane. The two are exclusive, like ZCode's editor/browser split;
   * both stay mounted (their buffers and terminals survive a switch).
   */
  webPane: boolean;
  /** Browser tabs of the open project; each live tab is a native webview. */
  webTabs: WebTab[];
  /** The tab on screen (null = none yet). */
  activeWebTabId: number | null;
  /**
   * A "focus the address bar" request (bumped per press). The input consumes
   * it once; the command itself only writes the counter.
   */
  webAddressFocus: number;

  openProject: (root: string) => Promise<void>;
  closeProject: () => Promise<void>;
  rescan: () => Promise<void>;
  /**
   * Applies a delta the project watcher reported (a file created, edited or
   * deleted outside the app — the agent, a shell, `git checkout`).
   */
  applyTreeDelta: (delta: { added: CodeEntry[]; removed: string[] }) => void;
  /**
   * Replaces the tree with the background scan of the opened project (the
   * full walk, which the open itself does not wait for). Events of another
   * project are filtered before they reach here.
   */
  applyTreeSnapshot: (tree: CodeTree) => void;
  /** The git status pushed after the project is already on screen. */
  setGitStatus: (status: GitStatus) => void;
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

  // ---- web pane ----
  /**
   * Show the web pane; `url` opens (or reuses) a tab at that address. Without
   * a URL it reveals the browser as it was, and a fresh empty tab when there
   * is none.
   */
  openWebPane: (url?: string) => void;
  /** Back to the code pane (the browser's tabs stay alive). */
  showCodePane: () => void;
  /** The sidebar button / shortcut: code ↔ web. */
  toggleWebPane: () => void;
  /** Opens a tab at `url` (or focuses it when already open); null at the cap. */
  openWebTab: (url: string) => number | null;
  /** A fresh blank tab whose address bar takes the keyboard (the + button). */
  newWebTab: () => void;
  closeWebTab: (id: number) => void;
  activateWebTab: (id: number) => void;
  /** The page navigated itself (a link, a redirect): follow it in the tab. */
  setWebTabUrl: (id: number, url: string) => void;
  /** The page reported its title (the tab strip). */
  setWebTabTitle: (id: number, title: string) => void;
  /** Ask the address bar of the active tab to take the keyboard. */
  requestWebAddressFocus: () => void;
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
  /**
   * Select a changed file in the tree's change view, unfolding its patch and
   * asking the diff pane to scroll it to the top.
   */
  setDiffFile: (path: string | null) => void;
  /** Consume the scroll request (exactly once). */
  clearDiffTarget: () => void;
  /** Fold or unfold one patch row, leaving the other rows as they are. */
  toggleDiffFile: (path: string) => void;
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
