import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { useSwitcherChord } from "@/components/useSwitcherChord";
import { inputGuards } from "@/lib/inputGuards";
import { useAppStore } from "@/state/appStore";
import { useProjectSidebarStore } from "@/code/projectSidebarStore";
import { relativeTime } from "@/code/projectGroups";
import { focusAgentComposer } from "@/code/agentFocus";
import { openSavedSession } from "@/code/openSession";
import { loadSessionRecency } from "@/code/sessionRecency";
import { buildSessionSwitcher } from "@/code/sessionSwitcher";

/**
 * The Agent region's switcher: the coding sessions of the recent projects,
 * grouped under their project, most recently seen first.
 *
 * The chord is ⌘S — the same "switch what this region is working on" key the
 * notes and code regions use for files. Search reads project names only; a
 * session is found by the project it belongs to, and its title is the row.
 * Picking a session in another checkout opens that project first and lands the
 * panel on the record (or attaches to the phone's live session).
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

  const results = useMemo(
    () => buildSessionSwitcher(groups, openedAt, activeSession, query),
    [groups, openedAt, activeSession, query],
  );
  const rows = useMemo(
    () => results.flatMap((group) => group.sessions.map((session) => ({ group, session }))),
    [results],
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
    const row = rowsRef.current[i];
    if (!row) return;
    const { session } = row;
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
          ? "没有匹配的项目"
          : "这些项目还没有保存过会话";

  return (
    <Modal open={open} onClose={close} width={620}>
      <div className="switcher">
        <input
          ref={inputRef}
          autoFocus
          className="switcher-input"
          placeholder="搜索项目名…"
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
          {rows.map(({ group, session }, i) => {
            const showHeader = i === 0 || rows[i - 1].group.key !== group.key;
            return (
              <Fragment key={`${session.workdir}\u0000${session.id}`}>
                {showHeader && (
                  <div className="switcher-group">
                    <span className="switcher-group-name">{group.name}</span>
                    <span className="switcher-group-time">{relativeTime(group.at)}</span>
                  </div>
                )}
                <div
                  className={`switcher-row is-session${i === index ? " active" : ""}`}
                  onMouseEnter={() => setIndex(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose(i);
                  }}
                >
                  <span className="switcher-name">{session.title}</span>
                  <span className="switcher-path">
                    {session.isWorktree ? `${session.sourceName} · ` : ""}
                    {relativeTime(session.at)}
                  </span>
                </div>
              </Fragment>
            );
          })}
          {rows.length === 0 && <div className="switcher-empty">{emptyText}</div>}
        </div>
      </div>
    </Modal>
  );
}
