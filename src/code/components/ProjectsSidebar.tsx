import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { homeApi, type AgentEvent } from "@/lib/tauri";
import { setActiveKeyRegion } from "@/commands/globalKeys";
import { useAppStore } from "@/state/appStore";
import { FolderTypeIcon } from "./FileIcon";
import {
  IconArchive,
  IconNewSession,
  IconOpenProject,
  IconPanelLeft,
  IconPhone,
  IconPin,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSpinner,
  IconTrash,
  IconWorktree,
} from "./ProjectIcons";
import { openProjectAt, openProjectDialog } from "../commands";
import {
  onSessionsChanged,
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
import { useCodeStore } from "../store";
import { visibleSessions, useProjectSidebarStore } from "../projectSidebarStore";
import {
  foldLeavingGroup,
  groupHasActivity,
  groupOpen,
  orderPinnedGroups,
  projectRowIntent,
  relativeTime,
  sessionMatches,
  type ProjectGroup,
  type ProjectSessionItem,
} from "../projectGroups";
import { treeKeyAction } from "../treeKeys";
import { ArchiveModal } from "./ArchiveModal";

/** One keyboard-navigable row of the session list, in visual order. */
type SidebarRow =
  | { kind: "group"; key: string; groupKey: string; group: ProjectGroup; open: boolean }
  | { kind: "session"; key: string; groupKey: string; item: ProjectSessionItem };

/** Row identities are namespaced: a group key and a workdir share the path shape. */
const groupRowKey = (key: string): string => `group:${key}`;
const sessionRowKey = (workdir: string, id: string): string => `session:${workdir}:${id}`;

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
 * project already has open (its current branch) — no menu in between. A git
 * project puts a branch action next to it, before the new-session button:
 * that one creates a worktree through the dialog and starts the session in
 * it. Opening a folder is the section header's plus.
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
 */
export function ProjectsSidebar() {
  const recent = useAppStore((s) => s.recentCodeProjects);
  const patchSettings = useAppStore((s) => s.patchSettings);
  const showToast = useAppStore((s) => s.showToast);
  const setModal = useAppStore((s) => s.setModal);
  const setRecentCodeProjects = useAppStore((s) => s.setRecentCodeProjects);
  const project = useCodeStore((s) => s.project);

  const groups = useProjectSidebarStore((s) => s.groups);
  const loading = useProjectSidebarStore((s) => s.loading);
  const shown = useProjectSidebarStore((s) => s.shown);
  const expandedGroup = useProjectSidebarStore((s) => s.expandedGroup);
  const pinned = useProjectSidebarStore((s) => s.pinned);
  const sessionsFocus = useProjectSidebarStore((s) => s.sessionsFocus);
  const activeSession = useProjectSidebarStore((s) => s.activeSession);
  const running = useProjectSidebarStore((s) => s.running);
  const refresh = useProjectSidebarStore((s) => s.refresh);
  const refreshGroup = useProjectSidebarStore((s) => s.refreshGroup);
  const showMore = useProjectSidebarStore((s) => s.showMore);
  const toggleGroup = useProjectSidebarStore((s) => s.toggleGroup);
  const expandGroup = useProjectSidebarStore((s) => s.expandGroup);
  const foldGroup = useProjectSidebarStore((s) => s.foldGroup);
  const togglePin = useProjectSidebarStore((s) => s.togglePin);
  const openWorktreeModal = useProjectSidebarStore((s) => s.openWorktreeModal);

  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  /**
   * The row whose destructive action is armed (a two-click confirm, ZCode's
   * shape): `archive:<workdir>:<id>` or `remove:<group key>`. Escape or a
   * pointerdown outside the armed button disarms it.
   */
  const [confirmKey, setConfirmKey] = useState<string | null>(null);

  const currentRoot = project?.root ?? null;
  const currentGroup = groups.find((g) => g.checkouts.some((c) => c.path === currentRoot)) ?? null;
  const activeGroupKey = currentGroup?.key ?? null;

  // The snapshot is a disk read (identity + worktrees + session records), so it
  // refreshes when the recent list gains or loses a project — not on every
  // render, and not when a project switch only moves the opened root to the
  // front. The rows keep their positions (the store stabilizes the order), so
  // a reorder changes nothing on screen; ZCode likewise does not re-read its
  // project tree when only the active task changes.
  const recentSetRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const next = new Set(recent);
    const previous = recentSetRef.current;
    recentSetRef.current = next;
    const same =
      previous !== null &&
      previous.size === next.size &&
      [...next].every((path) => previous.has(path));
    if (!same) void refresh(recent);
  }, [recent, refresh]);

  // The agent panel announces every session-record write. A new session only
  // enters the list once its first message created the record, so re-read the
  // affected group instead of waiting for the next project switch (ZCode
  // refreshes its task list from the same signal).
  useEffect(() => onSessionsChanged((workdir) => void refreshGroup(workdir)), [refreshGroup]);

  /**
   * The rows' statuses (running / 提问 / 授权) come from the backend's live
   * session registry. A turn start, a parked request and its answer are the
   * only moments that change them; each event schedules one cheap re-read
   * (coalesced, since a permission round can emit several events at once).
   * The panel's own busy flag is the immediate local mark; this overlay is
   * what keeps background projects truthful.
   */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshLive = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void useProjectSidebarStore.getState().refreshLive();
      }, 60);
    };
    const STATUS_EVENTS = new Set<AgentEvent["type"]>([
      "turn_start",
      "turn_end",
      "error",
      "permission_request",
      "permission_resolved",
      "question",
      "question_resolved",
    ]);
    let off: (() => void) | undefined;
    void listen<{ sessionId: string; event: AgentEvent }>("agent-event", (event) => {
      if (STATUS_EVENTS.has(event.payload.event.type)) refreshLive();
    })
      .then((unlisten) => {
        off = unlisten;
      })
      .catch(() => {
        // The harness / a window without the event bridge: the list still
        // refreshes from disk and the panel's local busy mark.
      });
    return () => {
      off?.();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // The search field mounts on demand; focus follows it once.
  useEffect(() => {
    if (searching) searchRef.current?.focus();
  }, [searching]);

  // An armed confirm never outlives its context: Escape, or a press anywhere
  // but the armed button, disarms it.
  useEffect(() => {
    if (confirmKey === null) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".cp-row-action.is-confirming")) return;
      setConfirmKey(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setConfirmKey(null);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [confirmKey]);

  const filtering = query.trim() !== "";
  const matches = (item: ProjectSessionItem) => sessionMatches(item, query);

  // The open project's folder is the one the accordion opens by default, so
  // switching projects reveals that project's sessions.
  useEffect(() => {
    if (activeGroupKey) expandGroup(activeGroupKey);
  }, [activeGroupKey, expandGroup]);

  /** The list's rows in visual order, shared by rendering and keyboard navigation. */
  const rows = useMemo(() => {
    const out: SidebarRow[] = [];
    for (const group of orderPinnedGroups(groups, pinned)) {
      const filtered = filtering
        ? group.sessions.filter((item) => sessionMatches(item, query))
        : null;
      if (filtered && filtered.length === 0) continue;
      const open = groupOpen({
        key: group.key,
        pinned,
        expandedKey: expandedGroup,
        filtering,
        // A project whose agent is running (or waiting for an answer) stays
        // unfolded: the row with the spinner / badge must be reachable.
        active: groupHasActivity(group),
      });
      out.push({ kind: "group", key: groupRowKey(group.key), groupKey: group.key, group, open });
      if (!open) continue;
      for (const item of filtered ?? visibleSessions(group, shown)) {
        out.push({
          kind: "session",
          key: sessionRowKey(item.workdir, item.id),
          groupKey: group.key,
          item,
        });
      }
    }
    return out;
  }, [groups, pinned, filtering, query, expandedGroup, shown]);

  // --- keyboard focus -------------------------------------------------------
  // The focus sits on the scrolling container, not on a row: a project switch
  // unmounts the rows of the group it leaves, and a focus on one of them would
  // fall to the document. A row draws the ring; the container owns the keys.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  /** The newest focus request this mount has handled (a remount must not replay an old one). */
  const handledFocus = useRef(0);

  const revealTo = useCallback((key: string) => {
    setFocusKey(key);
    setRevealTick((tick) => tick + 1);
  }, []);

  // The row with the keyboard: the explicit focus, otherwise the open session,
  // otherwise the first row. The fallbacks keep the keys off a row that a
  // refresh or a fold removed.
  const hasRow = (key: string | null) => key !== null && rows.some((row) => row.key === key);
  const activeRowKey = activeSession
    ? sessionRowKey(activeSession.workdir, activeSession.id)
    : null;
  const currentKey =
    (hasRow(focusKey) ? focusKey : null) ??
    (hasRow(activeRowKey) ? activeRowKey : null) ??
    rows[0]?.key ??
    null;

  // The command's one-shot request: open the active project's folder if it is
  // closed, take the keyboard and land on the open session (so ↑/↓ walks the
  // session rows first, which is what "focus the session list" means).
  useEffect(() => {
    if (sessionsFocus === 0 || sessionsFocus === handledFocus.current) return;
    // A just-revealed sidebar has no rows until its first disk snapshot lands;
    // consuming the request now would focus an empty column. The effect runs
    // again when the rows arrive.
    if (rows.length === 0) return;
    // The command lands on the open session, which lives in the open project's
    // folder: reopen that folder if the keyboard had folded it, so the landing
    // row exists (an already-open or pinned folder is left alone).
    if (activeGroupKey && expandedGroup !== activeGroupKey && !pinned.includes(activeGroupKey)) {
      expandGroup(activeGroupKey);
      return;
    }
    handledFocus.current = sessionsFocus;
    let target: string | null = hasRow(activeRowKey) ? activeRowKey : null;
    if (!target && activeGroupKey) {
      const at = rows.findIndex((row) => row.kind === "group" && row.group.key === activeGroupKey);
      if (at >= 0) {
        const next = rows[at + 1];
        target = next?.kind === "session" ? next.key : rows[at].key;
      }
    }
    target ??= rows[0]?.key ?? null;
    if (!target) return;
    bodyRef.current?.focus({ preventScroll: true });
    revealTo(target);
  }, [
    sessionsFocus,
    rows,
    activeRowKey,
    activeGroupKey,
    expandedGroup,
    pinned,
    expandGroup,
    revealTo,
  ]);

  // Scroll the focused row into view. The focus stays on the container, so
  // only the scroll container moves (`block: "nearest"` is the same promise as
  // a native row focus, without the second focus event).
  useEffect(() => {
    if (!focusKey) return;
    const body = bodyRef.current;
    if (!body) return;
    const row = [...body.querySelectorAll<HTMLElement>("[data-cp-row]")].find(
      (node) => node.dataset.cpRow === focusKey,
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [focusKey, revealTick]);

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
   * Move the keyboard to a row. Leaving a folder's block folds it — the
   * accordion closes behind the keyboard, so a step past the last session does
   * not leave a trail of open folders; stepping between two rows of one folder
   * keeps it open, and so does the folder holding the open session: walking
   * the list must not fold away the one the user is working in.
   */
  function revealRow(next: SidebarRow) {
    const from = rows.find((row) => row.key === currentKey);
    const expanded = foldLeavingGroup(
      expandedGroup,
      from?.groupKey ?? null,
      next.groupKey,
      activeGroupKey,
    );
    if (from && expanded !== expandedGroup) foldGroup(from.groupKey);
    revealTo(next.key);
  }

  /** Move the keyboard between neighbouring visible rows (out of range stays put). */
  function moveFocus(delta: number) {
    if (!currentKey) return;
    const index = rows.findIndex((row) => row.key === currentKey);
    if (index < 0) return;
    const next = rows[Math.min(rows.length - 1, Math.max(0, index + delta))];
    if (next) revealRow(next);
  }

  /**
   * The list's keys, handled on the container. The window-level dispatcher
   * runs first (capture) and consumes only chords it resolves; the plain keys
   * here are not bound to any command, so they arrive untouched.
   *
   * Enter opens the row: a folder unfolds for browsing (the accordion folds
   * the folder it leaves), a session switches and hands the keyboard to the
   * composer. ↑/↓ (or j/k) walk all visible rows and fold the folder they
   * leave, → unfolds, ← folds, Esc returns to the Agent input.
   */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    // The search field and the row actions keep their own keys: Enter in the
    // field must not open the row beside it, and a focused archive button must
    // not also activate its session.
    const target = event.target;
    if (target instanceof Element && target.closest("input, button, textarea")) return;
    if (!currentKey) return;
    const row = rows.find((entry) => entry.key === currentKey);
    if (!row) return;
    const action = treeKeyAction(event);
    if (!action) return;

    switch (action) {
      case "down":
        moveFocus(1);
        break;
      case "up":
        moveFocus(-1);
        break;
      case "first":
        if (rows[0]) revealRow(rows[0]);
        break;
      case "last": {
        const last = rows[rows.length - 1];
        if (last) revealRow(last);
        break;
      }
      case "right":
        if (row.kind === "group") expandGroup(row.group.key);
        break;
      case "left":
        if (row.kind === "group") toggleGroup(row.group.key);
        break;
      case "activate":
        // A folder opens for browsing (the accordion folds the previous one);
        // only a session switches project/session, and then hands the keyboard
        // to the composer. A cross-project switch remounts the panel's
        // conversation, not its input, so the focus lands once `openSession`
        // opened the checkout.
        if (row.kind === "group") toggleGroup(row.group.key);
        else void openSession(row.item).then(focusAgentComposer);
        break;
      case "release":
        // Back to the composer: the switch is done, the next move is typing.
        // A new session row (or another project's row) may have replaced the
        // list in the meantime; the panel owns the input either way.
        setFocusKey(null);
        bodyRef.current?.blur();
        useAppStore.getState().runAgentPanelCommand("focus-input");
        break;
    }
    event.preventDefault();
    event.stopPropagation();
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

  /** One session row; the worktree mark sits before the time (ZCode's shape). */
  function sessionRow(item: ProjectSessionItem) {
    const key = `${item.workdir}:${item.id}`;
    const rowKey = sessionRowKey(item.workdir, item.id);
    const active = activeSession?.id === item.id && activeSession.workdir === item.workdir;
    const isRunning =
      item.running ||
      (running !== null && running.workdir === item.workdir && running.id === item.id);
    const armed = confirmKey === `archive:${key}`;
    // The panel may still be appending to a streaming or open transcript;
    // moving that file would split the record (ZCode disables archive while
    // running for the same reason).
    const blocked = active || isRunning;
    return (
      <div
        key={key}
        className={`cp-row cp-session is-indented${active ? " is-active" : ""}${
          focusKey === rowKey ? " is-focus" : ""
        }`}
        role="button"
        tabIndex={0}
        data-cp-row={rowKey}
        title={`${item.title}\n${item.workdir}`}
        onClick={() => void openSession(item)}
        onFocus={() => setFocusKey(rowKey)}
      >
        {isRunning && (
          <span className="cp-running" title="正在生成回复">
            <IconSpinner />
          </span>
        )}
        <span className="cp-label">{item.title}</span>
        {item.isWorktree && (
          <span className="cp-worktree" title={`Worktree ${item.sourceName}`}>
            <IconWorktree />
          </span>
        )}
        {item.origin === "remote" && (
          <span className="cp-remote" title="手机发起的会话">
            <IconPhone />
          </span>
        )}
        {item.attention && (
          <span
            className={`cp-attention is-${item.attention}`}
            title={item.attention === "question" ? "这个会话在等你回答" : "这个会话在等工具授权"}
          >
            {item.attention === "question" ? "提问" : "授权"}
          </span>
        )}
        <span className="cp-time">{relativeTime(item.updatedAt)}</span>
        <button
          type="button"
          className={`cp-row-action${armed ? " is-confirming" : ""}`}
          disabled={blocked}
          title={
            active
              ? "当前打开的会话不能归档"
              : isRunning
                ? "正在生成回复，结束后再归档"
                : armed
                  ? "再次点击确认归档"
                  : "归档会话"
          }
          onClick={(event) => {
            event.stopPropagation();
            if (blocked) return;
            if (!armed) {
              setConfirmKey(`archive:${key}`);
              return;
            }
            setConfirmKey(null);
            void archiveSession(item);
          }}
        >
          {armed ? <span className="cp-confirm-label">确认</span> : <IconArchive />}
        </button>
      </div>
    );
  }

  /**
   * A project row: the folder, its open state and the project actions.
   * Clicking it switches the code area to the project (the open project only
   * folds, see `activateGroup`); the plus starts a session there, the pin
   * keeps it on top with its folder open. `current` drives the click behavior
   * and the actions, never the selected background — that belongs to the open
   * session row alone.
   */
  function projectRow(group: ProjectGroup, current: boolean, open: boolean) {
    const rowKey = groupRowKey(group.key);
    const isPinned = pinned.includes(group.key);
    const armed = confirmKey === `remove:${group.key}`;
    return (
      <div
        className={`cp-row cp-project-row${focusKey === rowKey ? " is-focus" : ""}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        data-cp-row={rowKey}
        title={
          current
            ? isPinned
              ? `${group.key}\n置顶项目保持展开`
              : `${group.key}\n点击或回车收起会话列表`
            : `${group.key}\n点击切换到该项目\n回车展开会话列表`
        }
        onClick={() => activateGroup(group)}
        onFocus={() => setFocusKey(rowKey)}
      >
        <span className="cp-row-icon">
          <FolderTypeIcon open={open} />
        </span>
        <span className="cp-label">{group.name}</span>
        <button
          type="button"
          className={`cp-row-action${isPinned ? " is-visible is-pinned" : ""}`}
          title={isPinned ? "取消置顶" : "置顶项目（总在顶部并展开会话）"}
          onClick={(event) => {
            event.stopPropagation();
            togglePin(group.key);
          }}
        >
          <IconPin />
        </button>
        {group.isGit && (
          <button
            type="button"
            className="cp-row-action"
            title="在新 Worktree 中新建会话"
            onClick={(event) => {
              event.stopPropagation();
              newWorktreeSession(group);
            }}
          >
            <IconWorktree />
          </button>
        )}
        <button
          type="button"
          className="cp-row-action"
          title="在此项目新建会话"
          onClick={(event) => {
            event.stopPropagation();
            void newSessionIn(group);
          }}
        >
          <IconNewSession />
        </button>
        {!current && (
          <button
            type="button"
            className={`cp-row-action${armed ? " is-confirming" : ""}`}
            title={armed ? "再次点击确认从列表移除" : "从项目列表移除（保留会话记录）"}
            onClick={(event) => {
              event.stopPropagation();
              if (!armed) {
                setConfirmKey(`remove:${group.key}`);
                return;
              }
              setConfirmKey(null);
              removeProject(group);
            }}
          >
            {armed ? <span className="cp-confirm-label">确认</span> : <IconTrash />}
          </button>
        )}
      </div>
    );
  }

  return (
    <aside className="code-projects" aria-label="项目与会话">
      <div className="code-projects-top" data-tauri-drag-region="deep">
        <button
          type="button"
          className="cp-icon-btn"
          title="收起项目侧栏 (⌘⌥B)"
          onClick={() => patchSettings({ codeProjectsOpen: false })}
        >
          <IconPanelLeft />
        </button>
      </div>

      <div className="code-projects-body" ref={bodyRef} tabIndex={-1} onKeyDown={handleKeyDown}>
        <div className="cp-newrow">
          {currentGroup?.isGit && (
            <button
              type="button"
              className="cp-icon-btn"
              title="在新 Worktree 中新建会话"
              onClick={() => newWorktreeSession(currentGroup)}
            >
              <IconWorktree />
            </button>
          )}
          <button
            type="button"
            className="cp-action"
            disabled={!currentGroup}
            title={currentGroup ? "在当前分支新建会话" : "先打开一个项目"}
            onClick={() => {
              if (currentGroup) void newSessionIn(currentGroup);
            }}
          >
            <span className="cp-row-icon">
              <IconNewSession />
            </span>
            <span className="cp-label">新建会话</span>
          </button>
        </div>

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
          const current = group.checkouts.some((checkout) => checkout.path === currentRoot);
          return (
            <div key={group.key} className="cp-project">
              {projectRow(group, current, open)}
              {open && visible.map((item) => sessionRow(item))}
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
          onClick={() => setModal("settings")}
        >
          <IconSettings />
        </button>
      </div>

      <ArchiveModal open={archiveOpen} onClose={() => setArchiveOpen(false)} group={currentGroup} />
    </aside>
  );
}
