import { invoke } from "@tauri-apps/api/core";
import type { PreviewBounds } from "@/lib/tauri";
import type {
  CodeEntry,
  CodeFile,
  CodeProjectInfo,
  CodeSearchHit,
  CodeTree,
  GitStatus,
  ResolvedServerInfo,
  ServerConfig,
  WorktreeInfo,
} from "./types";

/**
 * IPC surface of the code project.
 *
 * Every command lives in Rust `src-tauri/src/commands/code.rs`; the path
 * boundary is enforced by the backend (only paths inside the project root
 * pass), so the frontend never revalidates it.
 */
export const codeApi = {
  /** Open a project: scan the file tree and read the git status. */
  openProject: (root: string) => invoke<CodeProjectInfo>("code_open_project", { root }),
  /** Rescan the file tree. */
  rescan: (root: string) => invoke<CodeTree>("code_rescan", { root }),
  /**
   * One directory level of a lazy tree row (an ignore-hidden directory).
   * The project scan keeps the row only; the children are read on expand.
   */
  listDir: (root: string, path: string) => invoke<CodeEntry[]>("code_list_dir", { root, path }),
  /** Read a file together with its languageId. */
  readFile: (root: string, path: string) => invoke<CodeFile>("code_read_file", { root, path }),
  /** Write a file. */
  writeFile: (root: string, path: string, content: string) =>
    invoke<void>("code_write_file", { root, path, content }),
  /** Search file contents. */
  search: (root: string, query: string, limit?: number) =>
    invoke<CodeSearchHit[]>("code_search", { root, query, limit }),
  /** Fuzzy-search file names (quick open). */
  searchFiles: (root: string, query: string) =>
    invoke<import("./types").CodeEntry[]>("code_search_files", { root, query }),

  // ---- git ----
  gitStatus: (root: string) => invoke<GitStatus>("code_git_status", { root }),
  gitDiff: (root: string, path: string, staged: boolean) =>
    invoke<string>("code_git_diff", { root, path, staged }),
  gitStage: (root: string, path: string) => invoke<GitStatus>("code_git_stage", { root, path }),
  gitUnstage: (root: string, path: string) => invoke<GitStatus>("code_git_unstage", { root, path }),

  // ---- worktrees ----
  /** All worktrees of the project's repository (main worktree included). */
  worktreeList: (root: string) => invoke<WorktreeInfo[]>("code_worktree_list", { root }),
  /**
   * Create a worktree under `<main repo parent>/worktrees/<repo name>/<name>`;
   * `newBranch` selects "new branch from base (HEAD by default)" versus
   * "check out this existing branch".
   */
  worktreeCreate: (
    root: string,
    name: string,
    newBranch: boolean,
    branch: string,
    base?: string | null,
  ) =>
    invoke<WorktreeInfo>("code_worktree_create", {
      root,
      name,
      newBranch,
      branch,
      base: base ?? null,
    }),
  /** Remove a worktree; `force` discards a dirty checkout. */
  worktreeRemove: (root: string, path: string, force: boolean) =>
    invoke<void>("code_worktree_remove", { root, path, force }),
  /** Local branch names (the worktree branch picker). */
  gitBranches: (root: string) => invoke<string[]>("code_git_branches", { root }),
  /** The main worktree path (repository identity); null outside a repository. */
  gitMainRepo: (root: string) => invoke<string | null>("code_git_main_repo", { root }),

  // ---- language servers ----
  /** Which server handles this language (null = no built-in default). */
  lspResolve: (root: string, language: string, path: string, overrides?: ServerConfig) =>
    invoke<ResolvedServerInfo | null>("code_lsp_resolve", {
      root,
      language,
      path,
      overrides: overrides ?? null,
    }),
  /**
   * Make sure the server serving `path` is running.
   *
   * `path` picks the workspace: Python keeps one server per subproject because
   * each subproject has its own venv, so opening a file from another assignment
   * starts (or reuses) a second instance.
   */
  lspStart: (root: string, language: string, path: string, overrides?: ServerConfig) =>
    invoke<{ language: string; state: string }>("code_lsp_start", {
      root,
      language,
      path,
      overrides: overrides ?? null,
    }),
  /** Stop every language server of this project. */
  lspStop: (root: string) => invoke<void>("code_lsp_stop", { root }),
  /** Which language servers are alive right now. */
  lspStatus: (root: string) =>
    invoke<{ language: string; state: string }[]>("code_lsp_status", { root }),
  /** Sync content to the server (didOpen / didChange); false means it is not running. */
  lspSync: (root: string, path: string, content: string) =>
    invoke<boolean>("code_lsp_sync", { root, path, content }),
  /** Close a document. */
  lspClose: (root: string, path: string) => invoke<void>("code_lsp_close", { root, path }),
  /**
   * Forward a language server request.
   *
   * When `path` is given the backend injects `textDocument.uri` (the frontend
   * cannot invent a document); a server that is down or times out returns null.
   */
  lspRequest: (
    root: string,
    language: string,
    method: string,
    path: string | null,
    params: unknown,
  ) => invoke<unknown>("code_lsp_request", { root, language, method, path, params }),

  // ---- web pane (one native child webview per tab) ----
  /**
   * Shows (creating if needed) one tab's native view at `bounds`, loading
   * `url`. `initScript` re-installs the in-page key forwarding on every
   * navigation.
   */
  webPreviewShow: (label: string, url: string, bounds: PreviewBounds, initScript: string) =>
    invoke<void>("code_preview_show", { label, url, bounds, initScript }),
  /** Geometry-only update (divider drag, layout reflow, tab switch). */
  webPreviewSetBounds: (label: string, bounds: PreviewBounds) =>
    invoke<void>("code_preview_set_bounds", { label, bounds }),
  /** The native view covers the DOM: hide it while another pane / overlay is on top. */
  webPreviewSetVisible: (label: string, visible: boolean) =>
    invoke<void>("code_preview_set_visible", { label, visible }),
  /** Close one tab's view (the tab itself is gone). */
  webPreviewClose: (label: string) => invoke<void>("code_preview_close", { label }),
  /** Close every code-preview view (project switch / close). */
  webPreviewCloseAll: () => invoke<void>("code_preview_close_all"),
  /** Hand the keyboard to one tab's page (a tab switch made from inside it). */
  webPreviewFocus: (label: string) => invoke<void>("code_preview_focus", { label }),
  /** Browser navigation inside the page (back / forward / reload). */
  webPreviewAction: (label: string, action: "back" | "forward" | "reload") =>
    invoke<void>("code_preview_action", { label, action }),
};

/** What `term_open` returns: the backend session id plus the shell name. */
export interface TermOpenReply {
  termId: number;
  title: string;
}

/** One batched chunk of PTY output (base64: the stream may split a UTF-8 sequence). */
export interface TermOutputEvent {
  termId: number;
  data: string;
}

/** The shell process ended. */
export interface TermExitEvent {
  termId: number;
  exitCode: number;
}

/**
 * A terminal the agent opened through its `Terminal` tool. The code pane
 * adopts it as a tab: the user can watch and type into the shell the agent
 * drives, instead of it running invisibly.
 */
export interface TermCreatedEvent {
  termId: number;
  title: string;
  /** The agent session that opened it. */
  owner: string;
}

/**
 * IPC surface of the integrated terminal.
 *
 * The PTY lives in Rust (`src-tauri/src/term/`); the frontend only renders with
 * xterm and forwards keys. Output arrives as events (see `TermOutputEvent`),
 * never as a command result.
 */
export const termApi = {
  /** Spawn a login shell in the project root. */
  open: (root: string, cols: number, rows: number) =>
    invoke<TermOpenReply>("term_open", { root, cols, rows }),
  /** Keystrokes / paste, base64-encoded. */
  write: (termId: number, data: string) => invoke<void>("term_write", { termId, data }),
  resize: (termId: number, cols: number, rows: number) =>
    invoke<void>("term_resize", { termId, cols, rows }),
  /** Kill one shell (a repeated close is not an error). */
  close: (termId: number) => invoke<boolean>("term_close", { termId }),
  /** Kill every shell (closing the project). */
  closeAll: () => invoke<void>("term_close_all"),
};
