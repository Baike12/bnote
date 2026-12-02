/**
 * The session switcher's list model, pure and DOM-free.
 *
 * The panel answers "which conversation am I in"; this answers "which
 * conversations can I switch to", grouped by project. Ordering is the time the
 * panel last showed a session (the MRU map) or, for a session this window has
 * not shown yet, the record's own last write — the later of the two, because a
 * conversation that just received a reply is the one the user is likely to
 * return to.
 *
 * Search reads project names only: a session title is not how the user finds
 * a conversation across projects, the project is. A query keeps every matched
 * project, best match first, and fills the cap with its sessions newest first;
 * the other matched projects follow while there is room.
 */
import { fuzzyMatchPath } from "@/lib/fuzzy";
import type { ProjectGroup, ProjectSessionItem } from "./projectGroups";
import { sessionRecencyKey } from "./sessionRecency";

/** One session row of the switcher. */
export interface SessionSwitchItem {
  id: string;
  workdir: string;
  title: string;
  origin: "local" | "remote";
  /** `主仓库` for the main checkout, the worktree directory name otherwise. */
  sourceName: string;
  isWorktree: boolean;
  /** The ordering time (see the module comment). */
  at: number;
}

/** One project block: a header plus its sessions, newest first. */
export interface SessionSwitchGroup {
  /** The project group's identity (the repository key). */
  key: string;
  name: string;
  /** The newest visible session's time, for the header. */
  at: number;
  sessions: SessionSwitchItem[];
}

/** The default cap on the number of session rows. */
export const SESSION_SWITCH_LIMIT = 60;

function atOf(
  session: Pick<ProjectSessionItem, "workdir" | "id" | "updatedAt">,
  opened: Readonly<Record<string, number>>,
): number {
  return Math.max(opened[sessionRecencyKey(session.workdir, session.id)] ?? 0, session.updatedAt);
}

function toItem(
  session: ProjectSessionItem,
  opened: Readonly<Record<string, number>>,
): SessionSwitchItem {
  return {
    id: session.id,
    workdir: session.workdir,
    title: session.title,
    origin: session.origin,
    sourceName: session.sourceName,
    isWorktree: session.isWorktree,
    at: atOf(session, opened),
  };
}

function groupAt(group: ProjectGroup, opened: Readonly<Record<string, number>>): number {
  let at = 0;
  for (const session of group.sessions) at = Math.max(at, atOf(session, opened));
  return at;
}

/**
 * The switcher's blocks for one query. `current` is the session the panel is
 * showing; it leaves the empty-query jump list (switching to it is a no-op)
 * but stays findable by a typed query, like the file switcher's current file.
 */
export function buildSessionSwitcher(
  groups: readonly ProjectGroup[],
  opened: Readonly<Record<string, number>>,
  current: { workdir: string; id: string } | null,
  query: string,
  limit = SESSION_SWITCH_LIMIT,
): SessionSwitchGroup[] {
  const q = query.trim();
  const isCurrent = (session: ProjectSessionItem): boolean =>
    current !== null && session.workdir === current.workdir && session.id === current.id;

  const ordered = groups
    .filter((group) => group.sessions.length > 0)
    .map((group) => {
      const hit = q ? fuzzyMatchPath(q, group.name) : null;
      return { group, hit, at: groupAt(group, opened) };
    })
    .filter((entry) => !q || entry.hit !== null)
    .sort((a, b) => {
      // A typed query ranks the project that matches best first; the times
      // only separate equally good matches.
      if (a.hit && b.hit && a.hit.score !== b.hit.score) return b.hit.score - a.hit.score;
      if (a.at !== b.at) return b.at - a.at;
      return a.group.name.localeCompare(b.group.name);
    });

  const out: SessionSwitchGroup[] = [];
  let room = limit;
  for (const { group } of ordered) {
    if (room <= 0) break;
    const sessions = group.sessions
      .filter((session) => q.length > 0 || !isCurrent(session))
      .map((session) => toItem(session, opened))
      .sort((a, b) => b.at - a.at || a.title.localeCompare(b.title))
      .slice(0, room);
    if (sessions.length === 0) continue;
    out.push({
      key: group.key,
      name: group.name,
      at: sessions[0].at,
      sessions,
    });
    room -= sessions.length;
  }
  return out;
}
