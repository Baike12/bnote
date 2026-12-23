import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { type AgentEvent } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { useCodeStore } from "../store";
import { useProjectSidebarStore } from "../projectSidebarStore";
import { onSessionsChanged } from "../sessionRequest";

/**
 * The sidebar's data and local UI state: the store selectors it renders, the
 * search/archive/confirm state, and the effects that keep the disk snapshot
 * and the live statuses truthful.
 *
 * The rows themselves are derived by `useProjectSidebarRows`; this hook stops
 * at the snapshots and the open project's identity so the derived state keeps
 * one owner.
 */
export function useProjectSidebarData() {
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
  const showLess = useProjectSidebarStore((s) => s.showLess);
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

  // The open project's folder is the one the accordion opens by default, so
  // switching projects reveals that project's sessions.
  useEffect(() => {
    if (activeGroupKey) expandGroup(activeGroupKey);
  }, [activeGroupKey, expandGroup]);

  return {
    recent,
    patchSettings,
    showToast,
    setModal,
    setRecentCodeProjects,
    project,
    groups,
    loading,
    shown,
    expandedGroup,
    pinned,
    sessionsFocus,
    activeSession,
    running,
    refresh,
    refreshGroup,
    showMore,
    showLess,
    toggleGroup,
    expandGroup,
    foldGroup,
    togglePin,
    openWorktreeModal,
    searching,
    setSearching,
    query,
    setQuery,
    searchRef,
    archiveOpen,
    setArchiveOpen,
    confirmKey,
    setConfirmKey,
    currentRoot,
    currentGroup,
    activeGroupKey,
  };
}
