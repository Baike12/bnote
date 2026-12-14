import { runCommand } from "@/commands/registry";
import { useAppStore } from "@/state/appStore";
import { openProjectDialog } from "../commands";
import type { ProjectSessionItem } from "../projectGroups";
import { ArchiveModal } from "./ArchiveModal";
import {
  IconArchive,
  IconCodePane,
  IconNewSession,
  IconOpenProject,
  IconPanelLeft,
  IconPanelRight,
  IconRefresh,
  IconSchedule,
  IconSearch,
  IconSettings,
  IconWeb,
} from "./ProjectIcons";
import { useCodeStore } from "../store";
import { SidebarProjectRow, SidebarSessionRow } from "./SidebarRows";
import { useProjectSidebarActions } from "./useProjectSidebarActions";
import { useProjectSidebarData } from "./useProjectSidebarData";
import { useProjectSidebarNav } from "./useProjectSidebarNav";
import { useProjectSidebarRows } from "./useProjectSidebarRows";

/**
 * The leftmost column of code mode: the project-and-session list.
 *
 * One list, not two sections: the open project is not lifted into a separate
 * 「任务列表」 — its row keeps its position so the pointer never chases a row
 * that jumped. The store stabilizes that order. Only a session row carries the
 * selected background: the open project's row stays unhighlighted, so exactly
 * one row on screen reads as selected.
 *
 * The top action is a shortcut for the open project's new session; every
 * project row carries the same action. The session starts in the checkout the
 * project already has open (its current branch) — no menu in between; a
 * worktree session is the project row's own branch action. Under it sits the
 * scheduled-tasks entry (ZCode's automations row), which opens the schedule
 * panel. Opening a folder is the section header's plus.
 *
 * One project is one folder row plus its sessions: the main repository and its
 * linked worktrees are merged into that one list, so a worktree is not a
 * separate node. A session that ran in a worktree carries the branch mark at
 * the row's end, and its tooltip names the checkout. A group's identity is the
 * **main repository** (`code_git_main_repo`).
 *
 * The column is also the session switcher. One folder is open at a time: the
 * open project's folder by default, moved by Enter on another folder, while
 * pinned projects stay open. ↑/↓ (or j/k) walk the rows and close the folder
 * they leave; Enter on a folder unfolds it, Enter on a session switches to it
 * and hands the keyboard to the composer; `code.focus-sessions` (Agent region)
 * hands the keyboard over from the assistant composer — the chord is pressed
 * where the user is typing, and the list is where the next move is.
 *
 * The data, the derived rows, the actions and the keyboard focus live in
 * `useProjectSidebar*`; the rows themselves in `SidebarRows`. This component
 * only orders the hooks and draws the column's chrome.
 */
export function ProjectsSidebar() {
  const data = useProjectSidebarData();
  const { rows, filtering, matches } = useProjectSidebarRows({
    groups: data.groups,
    pinned: data.pinned,
    expandedGroup: data.expandedGroup,
    shown: data.shown,
    query: data.query,
  });
  const actions = useProjectSidebarActions({
    currentRoot: data.currentRoot,
    recent: data.recent,
    groups: data.groups,
    activeSession: data.activeSession,
    refresh: data.refresh,
    showToast: data.showToast,
    setRecentCodeProjects: data.setRecentCodeProjects,
    openWorktreeModal: data.openWorktreeModal,
    toggleGroup: data.toggleGroup,
  });
  const webPane = useCodeStore((s) => s.webPane);
  const pureMode = useAppStore((s) => s.settings.codePureMode);
  const { bodyRef, focusKey, setFocusKey, handleKeyDown } = useProjectSidebarNav({
    rows,
    activeSession: data.activeSession,
    activeGroupKey: data.activeGroupKey,
    expandedGroup: data.expandedGroup,
    pinned: data.pinned,
    sessionsFocus: data.sessionsFocus,
    expandGroup: data.expandGroup,
    foldGroup: data.foldGroup,
    toggleGroup: data.toggleGroup,
    openSession: actions.openSession,
    focusAgentComposer: actions.focusAgentComposer,
  });

  const {
    project,
    currentGroup,
    groups,
    loading,
    recent,
    refresh,
    showMore,
    togglePin,
    pinned,
    activeSession,
    running,
    searching,
    setSearching,
    query,
    setQuery,
    searchRef,
    archiveOpen,
    setArchiveOpen,
    confirmKey,
    setConfirmKey,
  } = data;

  return (
    <aside className="code-projects" aria-label="项目与会话">
      <div className="code-projects-top" data-tauri-drag-region="deep">
        <button
          type="button"
          className="cp-icon-btn"
          title="收起项目侧栏 (⌘⌥B)"
          onClick={() => data.patchSettings({ codeProjectsOpen: false })}
        >
          <IconPanelLeft />
        </button>
        {/* The content column's other occupant: the web pane (ZCode's browser
            tab). The icon names what a click shows — a globe while the code
            pane is up, brackets while the page is. The click runs the same
            command as ⌘⌥/ so the keyboard follows the content in both paths
            (the page or the address bar on show, the editor on hide). */}
        <button
          type="button"
          className={`cp-icon-btn${webPane ? " is-active" : ""}`}
          title={webPane ? "回到代码区 (⌘⌥/)" : "打开网页区 (⌘⌥/)"}
          aria-pressed={webPane}
          onClick={() => runCommand("code.toggle-web-pane")}
        >
          {webPane ? <IconCodePane /> : <IconWeb />}
        </button>
        {/* Code mode's normal ↔ pure layout switch. The button is the mouse's
            half of ⌘⌥. and is the only control that survives pure mode — the
            notes column's own header disappears with it. Pressed means pure
            mode is engaged, which is the state a highlight should report. */}
        <button
          type="button"
          className={`cp-icon-btn${pureMode ? " is-active" : ""}`}
          title={pureMode ? "回到普通模式 (⌘⌥.)" : "进入纯净模式 (⌘⌥.)"}
          aria-pressed={pureMode}
          onClick={() => runCommand("view.toggle-code-pure-mode")}
        >
          <IconPanelRight />
        </button>
      </div>

      <div className="code-projects-body" ref={bodyRef} tabIndex={-1} onKeyDown={handleKeyDown}>
        <button
          type="button"
          className="cp-action"
          disabled={!currentGroup}
          title={currentGroup ? "在当前分支新建会话" : "先打开一个项目"}
          onClick={() => {
            if (currentGroup) void actions.newSessionIn(currentGroup);
          }}
        >
          <span className="cp-row-icon">
            <IconNewSession />
          </span>
          <span className="cp-label">新建会话</span>
        </button>
        {/* ZCode's automations row, right under the new-session action: the
            scheduled tasks run on their own, so their list is a mode-wide
            entry, not an action of the agent composer. */}
        <button
          type="button"
          className="cp-action"
          title="定时任务(到点自动运行一个 Agent 会话)"
          onClick={() => data.setModal("schedules")}
        >
          <span className="cp-row-icon">
            <IconSchedule />
          </span>
          <span className="cp-label">定时任务</span>
        </button>

        <div className="cp-section">
          <span className="cp-section-title">项目</span>
          <button
            type="button"
            className="cp-icon-btn"
            title="打开项目…"
            onClick={() => void openProjectDialog()}
          >
            <IconOpenProject />
          </button>
          <span className="cp-section-spacer" />
          <button
            type="button"
            className={`cp-icon-btn${searching ? " is-active" : ""}`}
            title="搜索会话"
            onClick={() => {
              setSearching((on) => {
                if (on) setQuery("");
                return !on;
              });
            }}
          >
            <IconSearch />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            title="已归档（当前项目）"
            disabled={!currentGroup}
            onClick={() => setArchiveOpen(true)}
          >
            <IconArchive />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            title="刷新"
            onClick={() => void refresh(recent)}
          >
            <IconRefresh />
          </button>
        </div>

        {searching && (
          <input
            ref={searchRef}
            className="cp-search"
            placeholder="搜索会话…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setSearching(false);
                setQuery("");
              }
            }}
          />
        )}

        {rows.map((row, index) => {
          if (row.kind !== "group") return null;
          // The memo is the single source of truth for "open" and for which
          // sessions are visible: computing either again here let the folder
          // and its rows disagree (the keep-open rule lived only in the memo).
          const group = row.group;
          const open = row.open;
          const visible: ProjectSessionItem[] = [];
          for (let i = index + 1; i < rows.length && rows[i].kind === "session"; i += 1) {
            const next = rows[i];
            if (next.kind === "session") visible.push(next.item);
          }
          const current = group.checkouts.some((checkout) => checkout.path === data.currentRoot);
          return (
            <div key={group.key} className="cp-project">
              <SidebarProjectRow
                group={group}
                current={current}
                open={open}
                pinned={pinned}
                confirmKey={confirmKey}
                focusKey={focusKey}
                setFocusKey={setFocusKey}
                setConfirmKey={setConfirmKey}
                onActivate={() => actions.activateGroup(group)}
                onTogglePin={() => togglePin(group.key)}
                onNewWorktree={() => actions.newWorktreeSession(group)}
                onNewSession={() => void actions.newSessionIn(group)}
                onRemove={() => actions.removeProject(group)}
              />
              {open &&
                visible.map((item) => (
                  <SidebarSessionRow
                    key={`${item.workdir}:${item.id}`}
                    item={item}
                    activeSession={activeSession}
                    running={running}
                    confirmKey={confirmKey}
                    focusKey={focusKey}
                    setFocusKey={setFocusKey}
                    setConfirmKey={setConfirmKey}
                    onOpen={() => void actions.openSession(item)}
                    onArchive={() => void actions.archiveSession(item)}
                  />
                ))}
              {open && !filtering && group.sessions.length > visible.length && (
                <button type="button" className="cp-more" onClick={() => showMore(group.key)}>
                  显示更多
                </button>
              )}
              {open && !filtering && current && group.sessions.length === 0 && (
                <p className="cp-empty">这个项目还没有会话</p>
              )}
            </div>
          );
        })}

        {groups.length === 0 && (
          <p className="cp-empty">{loading ? "正在读取项目…" : "还没有打开项目"}</p>
        )}
        {filtering && groups.every((group) => group.sessions.filter(matches).length === 0) && (
          <p className="cp-empty">没有匹配的会话</p>
        )}
      </div>

      <div className="code-projects-foot">
        <span className="cp-avatar">{(project?.name ?? "b").slice(0, 1).toUpperCase()}</span>
        <span className="cp-label" title={project?.root ?? ""}>
          {project?.name ?? "代码模式"}
        </span>
        <button
          type="button"
          className="cp-icon-btn"
          title="设置"
          onClick={() => data.setModal("settings")}
        >
          <IconSettings />
        </button>
      </div>

      <ArchiveModal open={archiveOpen} onClose={() => setArchiveOpen(false)} group={currentGroup} />
    </aside>
  );
}
