import { readFileSync } from "node:fs";

/**
 * The project sidebar's source, as one string.
 *
 * The sidebar is split by concern (the component, the rows, and the hooks that
 * own the data, the derived rows, the actions and the keyboard focus). The
 * source gates pin wiring, and wiring may live in any of these files; reading
 * them together keeps a gate about the sidebar as a whole.
 */
export const sidebarSource = [
  "src/code/components/ProjectsSidebar.tsx",
  "src/code/components/SidebarRows.tsx",
  "src/code/components/useProjectSidebarData.ts",
  "src/code/components/useProjectSidebarRows.ts",
  "src/code/components/useProjectSidebarActions.ts",
  "src/code/components/useProjectSidebarNav.ts",
]
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");
