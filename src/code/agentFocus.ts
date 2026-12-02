import { setActiveKeyRegion } from "@/commands/globalKeys";
import { useAppStore } from "@/state/appStore";

/**
 * Hand the keyboard to the assistant, the destination `region.focus-agent`
 * uses — without its quote payload: the caller picked a session, not a code
 * selection, and the composer must not open holding one.
 */
export function focusAgentComposer(): void {
  setActiveKeyRegion("agent");
  const app = useAppStore.getState();
  // The assistant takes the middle column, exactly as the region chord does.
  app.setMainColumn("agent");
  app.runAgentPanelCommand("focus-input");
}
