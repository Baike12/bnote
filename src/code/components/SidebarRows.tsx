import { FolderTypeIcon } from "./FileIcon";
import {
  IconArchive,
  IconNewSession,
  IconPhone,
  IconPin,
  IconSpinner,
  IconTrash,
  IconWorktree,
} from "./ProjectIcons";
import {
  relativeTime,
  type ProjectGroup,
  type ProjectSessionItem,
  type RunningSession,
} from "../projectGroups";

/** One keyboard-navigable row of the session list, in visual order. */
export type SidebarRow =
  | { kind: "group"; key: string; groupKey: string; group: ProjectGroup; open: boolean }
  | { kind: "session"; key: string; groupKey: string; item: ProjectSessionItem };

/** Row identities are namespaced: a group key and a workdir share the path shape. */
export const groupRowKey = (key: string): string => `group:${key}`;
export const sessionRowKey = (workdir: string, id: string): string => `session:${workdir}:${id}`;

/** One session row; the worktree mark sits before the time (ZCode's shape). */
export function SidebarSessionRow({
  item,
  activeSession,
  running,
  confirmKey,
  focusKey,
  setFocusKey,
  setConfirmKey,
  onOpen,
  onArchive,
}: {
  item: ProjectSessionItem;
  activeSession: { workdir: string; id: string } | null;
  running: RunningSession | null;
  confirmKey: string | null;
  focusKey: string | null;
  setFocusKey: (key: string | null) => void;
  setConfirmKey: (key: string | null) => void;
  onOpen: () => void;
  onArchive: () => void;
}) {
  const key = `${item.workdir}:${item.id}`;
  const rowKey = sessionRowKey(item.workdir, item.id);
  const active = activeSession?.id === item.id && activeSession.workdir === item.workdir;
  const isRunning =
    item.running ||
    (running !== null && running.workdir === item.workdir && running.id === item.id);
  const armed = confirmKey === `archive:${key}`;
  // A streaming session keeps appending to its record, so moving that file
  // would split the transcript (ZCode disables archive while running for the
  // same reason). An open but idle session is archivable: the archive action
  // switches the panel to the previous session (see useProjectSidebarActions).
  const blocked = isRunning;
  return (
    <div
      className={`cp-row cp-session is-indented${active ? " is-active" : ""}${
        focusKey === rowKey ? " is-focus" : ""
      }`}
      role="button"
      tabIndex={0}
      data-cp-row={rowKey}
      title={`${item.title}\n${item.workdir}`}
      onClick={() => onOpen()}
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
          isRunning
            ? "正在生成回复，结束后再归档"
            : armed
              ? "再次点击确认归档"
              : active
                ? "归档当前会话(切回上一个会话)"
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
          onArchive();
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
export function SidebarProjectRow({
  group,
  current,
  open,
  pinned,
  confirmKey,
  focusKey,
  setFocusKey,
  setConfirmKey,
  onActivate,
  onTogglePin,
  onNewWorktree,
  onNewSession,
  onRemove,
}: {
  group: ProjectGroup;
  current: boolean;
  open: boolean;
  pinned: string[];
  confirmKey: string | null;
  focusKey: string | null;
  setFocusKey: (key: string | null) => void;
  setConfirmKey: (key: string | null) => void;
  onActivate: () => void;
  onTogglePin: () => void;
  onNewWorktree: () => void;
  onNewSession: () => void;
  onRemove: () => void;
}) {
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
      onClick={() => onActivate()}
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
          onTogglePin();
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
            onNewWorktree();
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
          onNewSession();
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
            onRemove();
          }}
        >
          {armed ? <span className="cp-confirm-label">确认</span> : <IconTrash />}
        </button>
      )}
    </div>
  );
}
