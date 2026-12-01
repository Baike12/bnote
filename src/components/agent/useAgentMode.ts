import { useEffect, useRef, type RefObject } from "react";
import type { AgentModeName } from "./useSessionFlow";

/**
 * Which agent definition the session runs with: code mode gets the coding
 * agent, creative mode wins inside study mode, everything else is the study
 * assistant. Kept in a ref so startSession (a long-lived callback) sees the
 * current shape without re-creating it.
 */
export function useAgentModeRef(
  mode: "study" | "code" | "invest",
  creativeMode: boolean,
): RefObject<AgentModeName> {
  const ref = useRef<AgentModeName>("study");
  useEffect(() => {
    ref.current =
      mode === "code"
        ? "coding"
        : mode === "invest"
          ? "invest"
          : creativeMode
            ? "creative"
            : "study";
  }, [mode, creativeMode]);
  return ref;
}
