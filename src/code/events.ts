import { listen } from "@tauri-apps/api/event";
import { useCodeStore } from "./store";
import { useProjectSidebarStore } from "./projectSidebarStore";
import { activeCodeEditor } from "./editor/registry";
import { refreshDiagnostics } from "./editor/lsp";
import type { CodeEntry, CodeTree, GitStatus, LspDiagnostic } from "./types";

/**
 * Event subscriptions for the language servers.
 *
 * The backend pushes diagnostics, server state and logs back; they land in the
 * store:
 * - diagnostics are keyed by file path (the editor reads them from the store
 *   and draws the inline marks);
 * - server state is keyed by language (the status bar shows whether the LSP is
 *   alive);
 * - logs keep the last few entries (to see what the server said when it
 *   misbehaves).
 *
 * The subscription is **application-scoped**, not component-scoped: language
 * servers stay alive while the project is open, so they keep pushing events
 * across panel remounts.
 */
/**
 * The server of the previous project keeps running until it is stopped, so its
 * events keep arriving after the switch. Every one of them carries `root`, and
 * only the events of the project currently open may reach the store — a late
 * diagnostic or log from the old project otherwise shows up under the new one
 * (the paths are project-relative, so they can collide outright).
 */
function fromThisProject(root: unknown): boolean {
  return sameProject(root, useCodeStore.getState().project?.root);
}

/** Whether an event of `payloadRoot` belongs to the project open as `currentRoot`. */
export function sameProject(payloadRoot: unknown, currentRoot: string | undefined): boolean {
  return (
    typeof payloadRoot === "string" && currentRoot !== undefined && payloadRoot === currentRoot
  );
}

function isPosition(value: unknown): value is { line: number; character: number } {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.line === "number" &&
    Number.isFinite(v.line) &&
    v.line >= 0 &&
    typeof v.character === "number" &&
    Number.isFinite(v.character) &&
    v.character >= 0
  );
}

/**
 * One diagnostic from the event payload, narrowed at the IPC edge.
 *
 * The Rust side forwards the server's diagnostic as received and turns a
 * missing range into `null` (lsp/client.rs `diagnostic_to_json`); several
 * servers really do publish range-less diagnostics. Everything downstream
 * indexes `range.start` (the problems panel draws the line, F8 cycles through
 * them, the lint source maps offsets), so a malformed element must not reach
 * the store: it has no location to show or jump to.
 */
export function parseDiagnostic(value: unknown): LspDiagnostic | null {
  if (!value || typeof value !== "object") return null;
  const d = value as Record<string, unknown>;
  const range = d.range as Record<string, unknown> | null | undefined;
  if (!range || !isPosition(range.start) || !isPosition(range.end)) return null;
  return {
    range: { start: range.start, end: range.end },
    severity: typeof d.severity === "number" ? d.severity : 1,
    code: typeof d.code === "string" || typeof d.code === "number" ? d.code : null,
    source: typeof d.source === "string" ? d.source : null,
    message: typeof d.message === "string" ? d.message : "",
  };
}

/**
 * One tree delta from the project watcher, narrowed at the IPC edge.
 *
 * The backend sends only what changed. Everything downstream folds the entry
 * list by its `path` and indexes `name`/`size` per row (see `buildTree`), so a
 * malformed element must not reach the store: it would either crash the fold
 * or render an empty row.
 */
function parseCodeEntry(raw: unknown): CodeEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (
    typeof e.path !== "string" ||
    typeof e.name !== "string" ||
    typeof e.isDir !== "boolean" ||
    typeof e.size !== "number"
  ) {
    return null;
  }
  // `lazy` marks a stub row whose level the scan did not walk (an
  // ignore-hidden directory); expanding it loads that level.
  return {
    path: e.path,
    name: e.name,
    isDir: e.isDir,
    size: e.size,
    ...(e.lazy === true ? { lazy: true } : {}),
  };
}

export function parseTreeDelta(value: unknown): {
  added: CodeEntry[];
  removed: string[];
  changed: string[];
} | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  const added = (Array.isArray(data.added) ? data.added : [])
    .map(parseCodeEntry)
    .filter((entry): entry is CodeEntry => entry !== null);
  const removed = (Array.isArray(data.removed) ? data.removed : []).filter(
    (p): p is string => typeof p === "string",
  );
  // Content changes move nothing in the tree; only the web preview reads them.
  const changed = (Array.isArray(data.changed) ? data.changed : []).filter(
    (p): p is string => typeof p === "string",
  );
  return { added, removed, changed };
}

/** One watcher flush of the open project, in relative paths. */
export interface TreeChange {
  changed: string[];
  removed: string[];
  added: string[];
}

const treeChangeListeners = new Set<(change: TreeChange) => void>();

/**
 * Subscribes to the open project's file changes (the same `code-tree-changed`
 * event the tree applies, fanned out here so the web preview can reload a
 * page whose file was rewritten without subscribing to Tauri twice).
 */
export function subscribeTreeChanges(fn: (change: TreeChange) => void): () => void {
  treeChangeListeners.add(fn);
  return () => {
    treeChangeListeners.delete(fn);
  };
}

function emitTreeChange(change: TreeChange): void {
  if (change.changed.length === 0 && change.removed.length === 0 && change.added.length === 0) {
    return;
  }
  for (const fn of [...treeChangeListeners]) fn(change);
}

/** A full tree from the background scan of an opened project. */
export function parseCodeTree(value: unknown): CodeTree | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.entries)) return null;
  return {
    entries: data.entries.map(parseCodeEntry).filter((entry): entry is CodeEntry => entry !== null),
    truncated: data.truncated === true,
  };
}

/** A git status pushed by the backend; narrowed at the IPC edge. */
export function parseGitStatus(value: unknown): GitStatus | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  if (typeof data.isRepo !== "boolean" || !Array.isArray(data.files)) return null;
  const files: GitStatus["files"] = [];
  for (const raw of data.files) {
    if (!raw || typeof raw !== "object") continue;
    const file = raw as Record<string, unknown>;
    if (
      typeof file.path !== "string" ||
      typeof file.index !== "string" ||
      typeof file.worktree !== "string" ||
      typeof file.added !== "number" ||
      typeof file.removed !== "number" ||
      typeof file.stagedAdded !== "number" ||
      typeof file.stagedRemoved !== "number"
    ) {
      continue;
    }
    files.push({
      path: file.path,
      origPath: typeof file.origPath === "string" ? file.origPath : null,
      index: file.index,
      worktree: file.worktree,
      added: file.added,
      removed: file.removed,
      stagedAdded: file.stagedAdded,
      stagedRemoved: file.stagedRemoved,
    });
  }
  return {
    isRepo: data.isRepo,
    root: typeof data.root === "string" ? data.root : null,
    branch: typeof data.branch === "string" ? data.branch : null,
    upstream: typeof data.upstream === "string" ? data.upstream : null,
    ahead: typeof data.ahead === "number" ? data.ahead : 0,
    behind: typeof data.behind === "number" ? data.behind : 0,
    files,
  };
}

export async function installCodeEvents(): Promise<() => void> {
  const offs: Array<() => void> = [];

  const add = async (event: string, handler: (payload: unknown) => void): Promise<void> => {
    try {
      const off = await listen(event, (e) => handler(e.payload));
      offs.push(off);
    } catch {
      // Outside Tauri (browser harness): no event source, skip silently.
    }
  };

  // Edits made outside the app (the agent, a shell, `git checkout`): the tree
  // follows the disk, like an editor's file watcher.
  await add("code-tree-changed", (payload) => {
    const data = payload as { root?: unknown; reset?: unknown } | null;
    if (!data || !fromThisProject(data.root)) return;
    if (data.reset === true) {
      // The ignore rules moved: the tree has to be rebuilt from disk.
      void useCodeStore.getState().rescan();
      return;
    }
    const delta = parseTreeDelta(payload);
    if (!delta) return;
    useCodeStore.getState().applyTreeDelta(delta);
    // Fan out after the store has the new tree: a subscriber that reads the
    // tree (the web preview's file list, a future change badge) sees the
    // same snapshot the tree shows.
    emitTreeChange({
      changed: delta.changed,
      removed: delta.removed,
      added: delta.added.map((entry) => entry.path),
    });
  });

  // The background half of a project open: the root level painted first, the
  // full walk and the git status land here. A late event of a project the user
  // already left is dropped by the root check.
  await add("code-tree-scanned", (payload) => {
    const data = payload as { root?: unknown; tree?: unknown } | null;
    if (!data || !fromThisProject(data.root)) return;
    const tree = parseCodeTree(data.tree);
    if (tree) useCodeStore.getState().applyTreeSnapshot(tree);
  });
  await add("code-git-status", (payload) => {
    const data = payload as { root?: unknown; status?: unknown } | null;
    if (!data || !fromThisProject(data.root)) return;
    const status = parseGitStatus(data.status);
    if (status) useCodeStore.getState().setGitStatus(status);
  });
  // The repository's own state files moved (a commit, a checkout, a stage):
  // `.git` is not part of the tree, so the tree watcher reports nothing for
  // those, and the change list would otherwise keep showing the old status.
  await add("code-git-changed", (payload) => {
    const data = payload as { root?: unknown } | null;
    if (!data || !fromThisProject(data.root)) return;
    useCodeStore.getState().scheduleGitRefresh();
  });

  await add("code-lsp-diagnostics", (payload) => {
    const data = payload as { root?: unknown; path?: unknown; diagnostics?: unknown } | null;
    if (!data || !fromThisProject(data.root) || typeof data.path !== "string") return;
    const diagnostics = Array.isArray(data.diagnostics)
      ? data.diagnostics.map(parseDiagnostic).filter((d): d is LspDiagnostic => d !== null)
      : [];
    useCodeStore.getState().setDiagnostics(data.path, diagnostics);
    // Diagnostics are pushed, so the editor never learns they changed on its
    // own — tell it to redraw them.
    const handle = activeCodeEditor();
    if (handle && handle.path === data.path) refreshDiagnostics(handle.view);
  });

  await add("code-lsp-status", (payload) => {
    const data = payload as { root?: unknown; language?: unknown; state?: unknown } | null;
    if (!data || !fromThisProject(data.root) || typeof data.language !== "string") return;
    useCodeStore
      .getState()
      .setLspState(data.language, typeof data.state === "string" ? data.state : "unknown");
  });

  // A turn boundary (local or phone-driven) is when the backend registry's
  // running flag flips; re-reading it keeps the sidebar's per-row spinner and
  // the remote badge honest without polling. The payload is the backend's
  // `{ sessionId, event }` envelope (agent/session/send.rs `emit`), not the
  // bare event: narrowing it wrong here made this subscription a silent no-op,
  // so a turn that ended while the sidebar was unmounted left its cached
  // "running" forever.
  let liveTimer: number | null = null;
  const scheduleLiveRefresh = () => {
    if (liveTimer !== null) return;
    liveTimer = window.setTimeout(() => {
      liveTimer = null;
      void useProjectSidebarStore.getState().refreshLive();
    }, 300);
  };
  const STATUS_EVENTS = new Set([
    "turn_start",
    "turn_end",
    "error",
    "origin_changed",
    "permission_request",
    "permission_resolved",
    "question",
    "question_resolved",
  ]);
  await add("agent-event", (payload) => {
    const type = (payload as { event?: { type?: unknown } } | null)?.event?.type;
    if (typeof type === "string" && STATUS_EVENTS.has(type)) scheduleLiveRefresh();
  });
  // A terminal event can be missed while the webview is throttled (the window
  // occluded, the machine asleep); regaining focus is the reconciliation
  // point, so a stale spinner cannot outlive the turn it announced.
  const onFocus = () => scheduleLiveRefresh();
  if (typeof window !== "undefined") window.addEventListener?.("focus", onFocus);
  await add("remote-event", (payload) => {
    const data = payload as { type?: unknown; status?: unknown } | null;
    if (data?.type === "status" && data.status === "online") scheduleLiveRefresh();
  });

  await add("code-lsp-log", (payload) => {
    const data = payload as {
      root?: unknown;
      language?: unknown;
      level?: unknown;
      message?: unknown;
    } | null;
    if (!data || !fromThisProject(data.root)) return;
    useCodeStore
      .getState()
      .appendLspLog(
        typeof data.language === "string" ? data.language : "?",
        typeof data.level === "number" ? data.level : 3,
        typeof data.message === "string" ? data.message : "",
      );
  });

  return () => {
    if (typeof window !== "undefined") window.removeEventListener?.("focus", onFocus);
    for (const off of offs) off();
    offs.length = 0;
  };
}
