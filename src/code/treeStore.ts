/**
 * The file tree's and the git status's state transitions, as one concern.
 *
 * They are split from the main store because they share exactly one writer
 * rule: the tree is replaced by a scan/snapshot, folded by a watcher delta, or
 * extended by one lazy level, and the git status follows the same events. The
 * debounce and the in-flight lazy reads live here with the actions that use
 * them instead of at the store's top level.
 */
import { codeApi } from "./api";
import { applyEntries } from "./tree";
import type { CodeState } from "./storeTypes";
import type { CodeEntry, GitStatus } from "./types";

type Get = () => CodeState;
type Set = (partial: Partial<CodeState> | ((state: CodeState) => Partial<CodeState>)) => void;

/**
 * How long the watcher notifications settle before the status is read. The
 * backend already debounces the disk burst (300 ms), so this only folds the
 * tree and git notifications of one flush into a single status read.
 */
const GIT_REFRESH_COALESCE_MS = 50;

/** Pending debounce of the watcher-driven git refresh. */
let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The newest status request. A read that finishes after a later one started,
 * or after the project changed, is stale and must not write.
 */
let gitRefreshSeq = 0;

/**
 * Lazy tree rows whose level is being fetched, keyed by `root\0path`. The tree
 * can be expanded right after opening the project, and two clicks on the same
 * chevron must not read the directory twice.
 */
const treeDirLoads = new Set<string>();

export type TreeActions = Pick<
  CodeState,
  | "applyTreeDelta"
  | "applyTreeSnapshot"
  | "setGitStatus"
  | "loadTreeDir"
  | "scheduleGitRefresh"
  | "refreshGit"
>;

export function createTreeActions(set: Set, get: Get): TreeActions {
  return {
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

    applyTreeSnapshot(tree) {
      const project = get().project;
      if (!project) return;
      set({ project: { ...project, tree } });
    },

    setGitStatus(status) {
      // A push is the newest state: any status read still in flight is older.
      gitRefreshSeq += 1;
      set({ git: status, gitRev: get().gitRev + 1 });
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
        void get().refreshGit();
      }, GIT_REFRESH_COALESCE_MS);
    },

    async refreshGit() {
      const root = get().project?.root;
      if (!root) return;
      const seq = ++gitRefreshSeq;
      let git: GitStatus | null = null;
      try {
        git = await codeApi.gitStatus(root);
      } catch {
        git = null;
      }
      // The project may have changed or a newer refresh started while the read
      // was in flight: only the newest answer for the project on screen writes.
      if (seq !== gitRefreshSeq || get().project?.root !== root) return;
      set({ git, gitRev: get().gitRev + 1 });
    },
  };
}
