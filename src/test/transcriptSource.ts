import { readFileSync } from "node:fs";

/**
 * The transcript's source, as one string.
 *
 * The transcript is split by concern (the streaming container and the card,
 * turn and tool renderers). The source gates pin wiring, and wiring may live
 * in any of these files; reading them together keeps a gate about the
 * transcript as a whole.
 */
export const transcriptSource = [
  "src/components/agent/Transcript.tsx",
  "src/components/agent/transcriptCards.tsx",
  "src/components/agent/transcriptTurn.tsx",
  "src/components/agent/transcriptTools.tsx",
]
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");
