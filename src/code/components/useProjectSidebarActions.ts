import { homeApi } from "@/lib/tauri";
import { setActiveKeyRegion } from "@/commands/globalKeys";
import { useAppStore } from "@/state/appStore";
import { openProjectAt } from "../commands";
import {
  requestNewSession,
  requestRemoteAttach,
  requestSessionRestore,
  setPendingCodeNewSession,
  setPendingCodeSession,
  setPendingRemoteAttach,
  takePendingCodeNewSession,
  takePendingCodeSession,
  takePendingRemoteAttach,
} from "../sessionRequest";
import { projectRowIntent, type ProjectGroup, type ProjectSessionItem } from "../projectGroups";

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
  refresh,
  showToast,
  setRecentCodeProjects,
  openWorktreeModal,
  toggleGroup,
}: {
  currentRoot: string | null;
  recent: string[];
  refresh: (recent: readonly string[]) => Promise<void>;
  showToast: (message: string) => void;
  setRecentCodeProjects: (recent: string[]) => void;
  openWorktreeModal: (root?: string) => void;
  toggleGroup: (key: string) => void;
}) {
  async function openSession(item: ProjectSessionItem) {
    // A phone-driven session is already live on the Mac: attach to it rather
    // than restoring the record into a second (and workdir-blocked) session.
    if (item.origin === "remote") {
      if (item.workdir === currentRoot) {
        requestRemoteAttach(item.id);
        return;
      }
      setPendingRemoteAttach(item.workdir, item.id);
      const ok = await openProjectAt(item.workdir);
      if (!ok) {
        takePendingRemoteAttach(item.workdir);
        showToast("会话所在的项目未能打开");
      }
      return;
    }
    if (item.workdir === currentRoot) {
      requestSessionRestore(item.id);
      return;
    }
    setPendingCodeSession(item.workdir, item.id);
    const ok = await openProjectAt(item.workdir);
    if (!ok) {
      // Drop the pending pick: the checkout did not open, so the next open of
      // that path must use the default landing spot, not this stale click.
      takePendingCodeSession(item.workdir);
      showToast("会话所在的项目未能打开");
    }
  }

  async function archiveSession(item: ProjectSessionItem) {
    try {
      await homeApi.archiveSession(item.workdir, item.id);
      await refresh(recent);
      showToast("会话已归档");
    } catch (e) {
      showToast(String(e));
    }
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
   * Hand the keyboard to the assistant, the destination `region.focus-agent`
   * uses — without its quote payload: the user picked a session, not a code
   * selection, and the composer must not open holding one.
   */
  function focusAgentComposer() {
    setActiveKeyRegion("agent");
    const app = useAppStore.getState();
    // The assistant takes the middle column, exactly as the region chord does.
    app.setMainColumn("agent");
    app.runAgentPanelCommand("focus-input");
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
