import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useAppStore } from "@/state/appStore";
import { foldLeavingGroup, type ProjectSessionItem } from "../projectGroups";
import { treeKeyAction } from "../treeKeys";
import { sessionRowKey, type SidebarRow } from "./SidebarRows";

/**
 * The sidebar's keyboard focus: a row identity plus a container-owned key
 * handler (a row unmounts when its folder closes, so a focus on the row would
 * fall to the document; the container survives). Also scrolls the focused row
 * into view and consumes the `code.focus-sessions` request.
 */
export function useProjectSidebarNav({
  rows,
  activeSession,
  activeGroupKey,
  expandedGroup,
  pinned,
  sessionsFocus,
  expandGroup,
  foldGroup,
  toggleGroup,
  openSession,
  focusAgentComposer,
}: {
  rows: SidebarRow[];
  activeSession: { workdir: string; id: string } | null;
  activeGroupKey: string | null;
  expandedGroup: string | null;
  pinned: string[];
  sessionsFocus: number;
  expandGroup: (key: string) => void;
  foldGroup: (key: string) => void;
  toggleGroup: (key: string) => void;
  openSession: (item: ProjectSessionItem) => Promise<void>;
  focusAgentComposer: () => void;
}) {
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

  return { bodyRef, focusKey, setFocusKey, handleKeyDown };
}
