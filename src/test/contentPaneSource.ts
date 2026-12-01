import { readFileSync } from "node:fs";

/**
 * The study content pane's source, as one string.
 *
 * The pane is split by concern (the component, the native preview lifecycle,
 * the web annotation wiring and the material-opening flow). The source gates
 * pin wiring, and wiring may live in any of these files; reading them together
 * keeps a gate about the pane as a whole.
 */
export const contentPaneSource = [
  "src/components/study/ContentPane.tsx",
  "src/study/previewScript.ts",
  "src/components/study/useStudyPreview.ts",
  "src/components/study/useWebAnnotations.ts",
  "src/components/study/useStudyLibrary.ts",
]
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");
