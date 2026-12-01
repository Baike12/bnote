import { useMemo } from "react";
import {
  groupHasActivity,
  groupOpen,
  orderPinnedGroups,
  sessionMatches,
  type ProjectGroup,
  type ProjectSessionItem,
} from "../projectGroups";
import { visibleSessions } from "../projectSidebarStore";
import { groupRowKey, sessionRowKey, type SidebarRow } from "./SidebarRows";

/**
 * The list's rows in visual order, shared by rendering and keyboard
 * navigation. `filtering` and `matches` come from the same search text, so the
 * rows and the "no match" state cannot disagree.
 */
export function useProjectSidebarRows({
  groups,
  pinned,
  expandedGroup,
  shown,
  query,
}: {
  groups: ProjectGroup[];
  pinned: string[];
  expandedGroup: string | null;
  shown: Record<string, number>;
  query: string;
}) {
  const filtering = query.trim() !== "";
  const matches = (item: ProjectSessionItem) => sessionMatches(item, query);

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

  return { rows, filtering, matches };
}
