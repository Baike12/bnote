import { useEffect } from "react";
import { useProjectSidebarStore } from "@/code/projectSidebarStore";
import type { AgentScopeKind } from "./agentBinding";

/**
 * Publish the panel's busy session to the projects sidebar, and retract the
 * mark when this publication ends — the turn ended, the panel went inactive
 * (it keeps streaming in the hidden host) or it was disposed.
 *
 * The store holds one local mark; the backend's live-session overlay carries
 * every other running session, so this only needs to publish the visible one
 * (the immediate spinner before the next overlay read). Without the
 * retraction the store kept asserting a running turn that was over, and the
 * row spun until another panel happened to publish over it.
 */
export function useRunningSessionReport(
  active: boolean,
  mode: AgentScopeKind,
  codeProject: { path: string } | null,
  runningFileId: string | null,
): void {
  useEffect(() => {
    // A background panel must not speak for the row: the visible project's
    // panel publishes the local busy mark, and the backend's live-session
    // overlay carries every other running session.
    if (!active) return;
    const sidebar = useProjectSidebarStore.getState();
    if (mode !== "code" || !codeProject || runningFileId === null) {
      sidebar.setRunningSession(null);
      return;
    }
    const mark = { workdir: codeProject.path, id: runningFileId };
    sidebar.setRunningSession(mark);
    return () => sidebar.clearRunningSession(mark);
  }, [active, mode, codeProject, runningFileId]);
}
