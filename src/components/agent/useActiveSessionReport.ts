import { useEffect } from "react";
import { useProjectSidebarStore } from "@/code/projectSidebarStore";
import { rememberSessionOpened } from "@/code/sessionRecency";
import type { AgentScopeKind } from "@/components/agent/agentBinding";

/**
 * Publish the session this panel is showing to the projects sidebar, and mark
 * it as the last one opened (the session switcher's MRU).
 *
 * The panel is the only writer of both facts: the sidebar's highlight and the
 * switcher's order follow what is actually on screen, not the click that asked
 * for a restore. Showing the session is the event — a restore, a fork and a
 * phone attach all land here — and a background panel reports nothing.
 */
export function useActiveSessionReport(
  active: boolean,
  mode: AgentScopeKind,
  codeProject: { path: string } | null,
  sessionFileId: string | null,
): void {
  useEffect(() => {
    if (!active || mode !== "code" || !codeProject) return;
    useProjectSidebarStore.getState().setActiveSession(codeProject.path, sessionFileId);
    if (sessionFileId) rememberSessionOpened(codeProject.path, sessionFileId);
  }, [active, mode, codeProject, sessionFileId]);
}
