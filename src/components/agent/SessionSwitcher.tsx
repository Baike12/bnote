import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { useSwitcherChord } from "@/components/useSwitcherChord";
import { inputGuards } from "@/lib/inputGuards";
import { useHoverSelect } from "@/lib/hoverSelect";
import { useAppStore } from "@/state/appStore";
import { useProjectSidebarStore } from "@/code/projectSidebarStore";
import { relativeTime } from "@/code/projectGroups";
import { focusAgentComposer } from "@/code/agentFocus";
import { openSavedSession } from "@/code/openSession";
import { loadSessionRecency } from "@/code/sessionRecency";
import { buildSessionSwitcher } from "@/code/sessionSwitcher";
import { imeApply, imeSyncToEditor } from "@/editor/imeSwitch";

/**
 * The Agent region's switcher: the coding sessions of the recent projects in
 * one flat list, most recently seen first.
 *
 * The chord is ⌘S — the same "switch what this region is working on" key the
 * notes and code regions use for files. Session-first: a project's name is a
 * tag on the row, not a header that its sessions hide behind, so two sessions
 * of the same project sit wherever their recency puts them. Search reads a
 * session's last user input, title and project name (`buildSessionSwitcher`),
 * and each row shows that last input. Picking a session in another checkout
 * opens that project first and lands the panel on the record (or attaches to
 * the phone's live session).
 */
export function SessionSwitcher() {
  const open = useAppStore((s) => s.modal === "session-switcher");
  const setModal = useAppStore((s) => s.setModal);
  const recent = useAppStore((s) => s.recentCodeProjects);
  const groups = useProjectSidebarStore((s) => s.groups);
  const loading = useProjectSidebarStore((s) => s.loading);
  const activeSession = useProjectSidebarStore((s) => s.activeSession);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const hover = useHoverSelect(setIndex);
  const [openedAt, setOpenedAt] = useState<Record<string, number>>({});
  const inputRef = useRef<HTMLInputElement>(null);

  // A fresh disk snapshot each time it opens: another window or the phone may
  // have written sessions since the last look.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIndex(0);
    setOpenedAt(loadSessionRecency());
    void useProjectSidebarStore.getState().refresh(useAppStore.getState().recentCodeProjects);
  }, [open]);

  // IME follow: session search is ASCII typing (project names are English) —
  // switch to the English source while the switcher is open, hand it back on
  // close through the shared IME scope.
  useEffect(() => {
    if (!open) return;
    const { settings } = useAppStore.getState();
    if (!settings.ime.enabled) return;
    imeApply(settings.ime.normalSource);
    return () => imeSyncToEditor();
  }, [open]);

  const rows = useMemo(
    () => buildSessionSwitcher(groups, openedAt, activeSession, query),
    [groups, openedAt, activeSession, query],
  );
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const indexRef = useRef(index);
  indexRef.current = index;

  const close = () => {
    setModal(null);
    setQuery("");
    setIndex(0);
  };

  const choose = (i: number) => {
    const session = rowsRef.current[i];
    if (!session) return;
    close();
    // The panel already shows it: switching to itself would only re-read the
    // record, so hand the keyboard back instead.
    if (
      activeSession &&
      activeSession.workdir === session.workdir &&
      activeSession.id === session.id
    ) {
      focusAgentComposer();
      return;
    }
    void openSavedSession(session).then((ok) => {
      if (ok) focusAgentComposer();
    });
  };

  useSwitcherChord(
    open,
    rows.length,
    (dir) => setIndex((i) => (i + dir + rows.length) % Math.max(rows.length, 1)),
    () => choose(indexRef.current),
  );

  const emptyText =
    loading && groups.length === 0
      ? "读取会话…"
      : recent.length === 0
        ? "还没有打开过代码项目"
        : query.trim()
          ? "没有匹配的会话"
          : "这些项目还没有保存过会话";

  return (
    <Modal open={open} onClose={close} width={620}>
      <div className="switcher">
        <input
          ref={inputRef}
          autoFocus
          className="switcher-input"
          placeholder="搜索会话或项目…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(rows.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(index);
            }
          }}
          {...inputGuards}
        />
        <div className="switcher-results">
          {rows.map((session, i) => (
            <div
              key={`${session.workdir}\u0000${session.id}`}
              className={`switcher-row is-session${i === index ? " active" : ""}`}
              onPointerMove={() => hover(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(i);
              }}
            >
              <span className="switcher-project" title={session.project}>
                {session.project}
              </span>
              <span className="switcher-name" title={session.lastInput}>
                {session.lastInput}
              </span>
              <span className="switcher-path">
                {session.isWorktree ? `${session.sourceName} · ` : ""}
                {relativeTime(session.at)}
              </span>
            </div>
          ))}
          {rows.length === 0 && <div className="switcher-empty">{emptyText}</div>}
        </div>
      </div>
    </Modal>
  );
}
