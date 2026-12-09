import { useEffect, useState } from "react";
import { agentApi, type AgentConfig, type SkillInfo } from "@/lib/tauri";

export type AgentModeName = "study" | "creative" | "coding" | "invest";

/**
 * The catalog (providers/models) and the skill list of one agent mode.
 *
 * Both are disk reads gated on `agentConfigVersion`: saving the settings
 * bumps it, and a result that arrives after a newer read is dropped.
 */
export function usePanelCatalog(
  agentConfigVersion: number,
  agentMode: AgentModeName,
  agentWorkdir: string | null,
) {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(null);

  // The skill list: the input box / the completion and the creative mode
  // welcome page use it; it is refreshed after the config is saved (the skill
  // directory may have changed) and when the mode changes (each mode scans its
  // own roots). A failure silently leaves it empty (the browser harness has no
  // backend).
  useEffect(() => {
    let cancelled = false;
    void agentApi
      .listSkills(agentMode, agentWorkdir)
      .then((list) => {
        // The settings page needs the disabled rows to render their switch;
        // the composer must not offer them.
        if (!cancelled) setSkills(list.filter((skill) => !skill.disabled));
      })
      .catch(() => {
        if (!cancelled) setSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, [agentConfigVersion, agentMode, agentWorkdir]);

  // The model picker and the footnote read the saved catalog. If the config
  // changed again while it was being read (saving the settings bumps the
  // version), the stale result is dropped.
  useEffect(() => {
    let cancelled = false;
    void agentApi
      .getConfig()
      .then((cfg) => {
        if (cancelled) return;
        setAgentConfig(cfg);
      })
      .catch(() => {
        if (!cancelled) setAgentConfig(null);
      });
    return () => {
      cancelled = true;
    };
  }, [agentConfigVersion]);

  return { skills, agentConfig };
}
