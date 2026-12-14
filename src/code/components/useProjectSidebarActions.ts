import { homeApi } from "@/lib/tauri";
import { openProjectAt } from "../commands";
import { focusAgentComposer } from "../agentFocus";
import { openSavedSession } from "../openSession";
import {
  requestNewSession,
  setPendingCodeNewSession,
  takePendingCodeNewSession,
} from "../sessionRequest";
import { loadSessionRecency } from "../sessionRecency";
import {
  previousSessionAfter,
  projectRowIntent,
  type ProjectGroup,
  type ProjectSessionItem,
} from "../projectGroups";

/**
 * The sidebar's actions: switching to a session or a project, archiving and
 * removing, and starting a fresh session in a project or its worktree.
 *
 * Every effect on the app (store writes, IPC, toasts) enters here; the
 * presentational rows only report which action the user picked.
 */
export function useProjectSidebarActions({
  currentRoot,
  recent,
  groups,
  activeSession,
  refresh,
  showToast,
  setRecentCodeProjects,
  openWorktreeModal,
  toggleGroup,
}: {
  currentRoot: string | null;
  recent: string[];
  groups: readonly ProjectGroup[];
  activeSession: { workdir: string; id: string } | null;
  refresh: (recent: readonly string[]) => Promise<void>;
  showToast: (message: string) => void;
  setRecentCodeProjects: (recent: string[]) => void;
  openWorktreeModal: (root?: string) => void;
  toggleGroup: (key: string) => void;
}) {
  async function openSession(item: ProjectSessionItem) {
    await openSavedSession(item);
  }

  async function archiveSession(item: ProjectSessionItem) {
    const wasActive = activeSession?.workdir === item.workdir && activeSession.id === item.id;
    // Pick the landing spot before the record moves: the group's remaining
    // sessions are the candidates, ordered by when this window last showed
    // them. The panel drops the archived conversation once the switch runs.
    const group = groups.find((g) => g.checkouts.some((c) => c.path === item.workdir));
    const previous = wasActive
      ? previousSessionAfter(group?.sessions ?? [], item, loadSessionRecency())
      : null;
    try {
      await homeApi.archiveSession(item.workdir, item.id);
      await refresh(recent);
      showToast("会话已归档");
    } catch (e) {
      showToast(String(e));
      return;
    }
    if (!wasActive) return;
    if (previous && (await openSavedSession(previous))) return;
    // The project has no other session (or the switch could not open one):
    // start a fresh conversation so the archived record is no longer live.
    requestNewSession();
  }

  /**
   * Drop a project from the sidebar list. ZCode's soft delete: only the row
   * goes away — the session records stay on disk, so reopening the folder
   * restores the whole history.
   */
  function removeProject(group: ProjectGroup) {
    const drop = new Set([group.key, ...group.checkouts.map((c) => c.path)]);
    setRecentCodeProjects(recent.filter((path) => !drop.has(path)));
    showToast("已从项目列表移除，会话记录保留");
  }

  /**
   * A project row's click: another project becomes the open one (the row is
   * the switcher); the open-project rule above then reveals its sessions. The
   * open project has nothing to switch to, so its row folds/unfolds the list
   * (a pinned project stays open, see the store).
   */
  function activateGroup(group: ProjectGroup) {
    const intent = projectRowIntent(group, currentRoot);
    if (intent.kind === "fold") {
      toggleGroup(group.key);
      return;
    }
    // A failure is reported by openProjectAt (the row keeps its current state).
    void openProjectAt(intent.root);
  }

  /**
   * A project's "new session": the panel is already mounted for the open
   * project (one-shot restart), otherwise the checkout opens with a pending
   * "start fresh" marker that outranks the restore-the-newest rule.
   */
  async function newSessionIn(group: ProjectGroup) {
    if (currentRoot !== null && group.checkouts.some((c) => c.path === currentRoot)) {
      requestNewSession();
      return;
    }
    setPendingCodeNewSession(group.root);
    const ok = await openProjectAt(group.root);
    if (!ok) {
      takePendingCodeNewSession(group.root);
      showToast("项目未能打开");
    }
  }

  /**
   * The branch action beside "new session": create a worktree and land the
   * new session in it. The dialog opens the fresh checkout, which has no
   * session record, so the panel starts a new conversation there.
   */
  function newWorktreeSession(group: ProjectGroup) {
    openWorktreeModal(group.root);
  }

  return {
    openSession,
    archiveSession,
    removeProject,
    activateGroup,
    focusAgentComposer,
    newSessionIn,
    newWorktreeSession,
  };
}
