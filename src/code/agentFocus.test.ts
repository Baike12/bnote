import { describe, expect, it, vi } from "vitest";

vi.mock("@/commands/globalKeys", () => ({ setActiveKeyRegion: vi.fn() }));

import { setActiveKeyRegion } from "@/commands/globalKeys";
import { useAppStore } from "@/state/appStore";
import { focusAgentComposer } from "./agentFocus";

describe("focusAgentComposer", () => {
  it("claims the Agent region, opens the assistant column and focuses its input", () => {
    const setMainColumn = vi.fn();
    const runAgentPanelCommand = vi.fn();
    useAppStore.setState({ setMainColumn, runAgentPanelCommand });
    focusAgentComposer();
    expect(setActiveKeyRegion).toHaveBeenCalledWith("agent");
    expect(setMainColumn).toHaveBeenCalledWith("agent");
    expect(runAgentPanelCommand).toHaveBeenCalledWith("focus-input");
  });
});
