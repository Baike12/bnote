import { readFileSync } from "node:fs";

/**
 * The assistant panel's source, as one string.
 *
 * The panel is split by concern (the component, its view, and the hooks that
 * own the session flow, the stream, the sending path and the commands). The
 * source gates pin wiring, and wiring may live in any of these files; reading
 * them together keeps a gate about the panel as a whole.
 */
export const panelSource = [
  "src/components/agent/AgentPanel.tsx",
  "src/components/agent/AgentPanelView.tsx",
  "src/components/agent/AgentForkPopup.tsx",
  "src/components/agent/useAgentConversation.ts",
  "src/components/agent/useSessionFlow.ts",
  "src/components/agent/useSessionBootstrap.ts",
  "src/components/agent/useSendPath.ts",
  "src/components/agent/useEditPath.ts",
  "src/components/agent/usePanelCommands.ts",
  "src/components/agent/useAgentStream.ts",
  "src/components/agent/usePanelStream.ts",
  "src/components/agent/useComposerHandlers.ts",
  "src/components/agent/useTranscriptScroll.ts",
  "src/components/agent/usePromptHistory.ts",
  "src/components/agent/useModelSwitch.ts",
  "src/components/agent/useSessionJobs.ts",
  "src/components/agent/useSessionPresence.ts",
  "src/components/agent/usePanelCatalog.ts",
]
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");
