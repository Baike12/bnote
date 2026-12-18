/**
 * The session switcher's list model, pure and DOM-free.
 *
 * The panel answers "which conversation am I in"; this answers "which
 * conversations can I switch to". **Session-first**: one flat list, most
 * recently seen first. Grouping by project made a project's sessions hide
 * behind each other — with two sessions in one project, reaching the second
 * one meant walking past the first. The project is a label on each row now,
 * not a container around them.
 *
 * Ordering is the time the panel last showed a session (the MRU map) or, for a
 * session this window has not shown yet, the record's own last write — the
 * later of the two, because a conversation that just received a reply is the
 * one the user is likely to return to.
 *
 * Search reads the session's last user input, its title, its project name and
 * a worktree's own name; terms may split across them ("alpha notes" finds a
 * title mentioning notes in project alpha). Matching a session's own text
 * ranks first, a split session/project match next, a project-only match last —
 * the list is session-first.
 */
import { fuzzyMatchTerms } from "@/lib/fuzzy";
import type { ProjectGroup, ProjectSessionItem } from "./projectGroups";
import { sessionRecencyKey } from "./sessionRecency";

/** One session row of the switcher. */
export interface SessionSwitchItem {
  id: string;
  workdir: string;
  title: string;
  /** What the user last asked (falls back to the title when the record has none); the row shows this. */
  lastInput: string;
  origin: "local" | "remote";
  /** `主仓库` for the main checkout, the worktree directory name otherwise. */
  sourceName: string;
  isWorktree: boolean;
  /** The project (repository) the session belongs to; drawn as the row's tag. */
  project: string;
  /** The ordering time (see the module comment). */
  at: number;
}

/** The default cap on the number of session rows. */
export const SESSION_SWITCH_LIMIT = 60;

/**
 * How a row matched the query, best first: its own title, a query split
 * across title and project, the project alone. The tier decides before the
 * fuzzy score does, so a long project name cannot outrank a session the user
 * typed by name.
 */
type MatchTier = 2 | 1 | 0;

/** The project side of the search text (a worktree is found by its own name). */
function projectText(item: SessionSwitchItem): string {
  return item.isWorktree ? `${item.project} ${item.sourceName}` : item.project;
}

function atOf(
  session: Pick<ProjectSessionItem, "workdir" | "id" | "updatedAt">,
  opened: Readonly<Record<string, number>>,
): number {
  return Math.max(opened[sessionRecencyKey(session.workdir, session.id)] ?? 0, session.updatedAt);
}

function toItem(
  session: ProjectSessionItem,
  project: string,
  opened: Readonly<Record<string, number>>,
): SessionSwitchItem {
  return {
    id: session.id,
    workdir: session.workdir,
    title: session.title,
    lastInput: session.lastInput || session.title,
    origin: session.origin,
    sourceName: session.sourceName,
    isWorktree: session.isWorktree,
    project,
    at: atOf(session, opened),
  };
}

/** The session's own text: what the user last asked and the generated title. */
function sessionText(item: SessionSwitchItem): string {
  return `${item.lastInput} ${item.title}`;
}

/** What the row can be found by as a whole: its own text and where it lives. */
function searchText(item: SessionSwitchItem): string {
  return `${sessionText(item)} ${projectText(item)}`;
}

/**
 * The switcher's rows for one query. `current` is the session the panel is
 * showing; it leaves the empty-query list (switching to it is a no-op) but
 * stays findable by a typed query, like the file switcher's current file.
 */
export function buildSessionSwitcher(
  groups: readonly ProjectGroup[],
  opened: Readonly<Record<string, number>>,
  current: { workdir: string; id: string } | null,
  query: string,
  limit = SESSION_SWITCH_LIMIT,
): SessionSwitchItem[] {
  const q = query.trim();
  const hits: { item: SessionSwitchItem; score: number; tier: MatchTier }[] = [];
  for (const group of groups) {
    for (const session of group.sessions) {
      const isCurrent =
        current !== null && session.workdir === current.workdir && session.id === current.id;
      if (!q && isCurrent) continue;
      const item = toItem(session, group.name, opened);
      if (!q) {
        hits.push({ item, score: 0, tier: 0 });
        continue;
      }
      const hit = fuzzyMatchTerms(q, searchText(item));
      if (!hit) continue;
      const tier: MatchTier =
        fuzzyMatchTerms(q, sessionText(item)) !== null
          ? 2
          : fuzzyMatchTerms(q, projectText(item)) !== null
            ? 0
            : 1;
      hits.push({ item, score: hit.score, tier });
    }
  }
  hits.sort(
    (a, b) =>
      b.tier - a.tier ||
      b.score - a.score ||
      b.item.at - a.item.at ||
      a.item.title.localeCompare(b.item.title) ||
      a.item.project.localeCompare(b.item.project),
  );
  return hits.slice(0, limit).map(({ item }) => item);
}
