/**
 * The layer registry: which alarming layer owns each module that no test
 * reaches.
 *
 * `testLayerMap.gate.test.ts` builds the import graph from every test file and
 * fails on a module that is neither reachable from a test nor named here. The
 * registry exists because the coverage config's exclusions alone are a claim,
 * not an alarm: it excluded every `.tsx` and every component hook "because E2E
 * covers them", while the repository had two E2E specs. An exclusion is only
 * honest when the replacing layer is named, per family, next to the evidence.
 *
 * Rules the gate enforces:
 *   e2e      — `target` is a spec under e2e/specs/ that mounts the family.
 *   deployed — `target` is a row (its first cell) in docs/DEPLOYED-CHECKS.md.
 *   types    — the module emits no runtime code (a type mirror).
 *   worker   — a worker entry loaded by URL, exercised when its feature runs.
 *
 * A logic module (`.ts`, not a `use*.ts` hook) may only be registered as
 * `types` or `worker`: everything else must be reachable from a test.
 */
export type LayerFamily = {
  prefix: string;
  layer: "e2e" | "deployed" | "types" | "worker";
  target: string;
  note: string;
};

export const LAYER_FAMILIES: LayerFamily[] = [
  {
    prefix: "src/App.tsx",
    layer: "e2e",
    target: "e2e/specs/app.e2e.ts",
    note: "the spec boots the real app, opens notes and drives the palette",
  },
  {
    prefix: "src/main.tsx",
    layer: "e2e",
    target: "e2e/specs/app.e2e.ts",
    note: "the boot path: the spec's app is the only build that runs it",
  },
  {
    prefix: "src/components/agent/",
    layer: "e2e",
    target: "e2e/specs/agentPanel.e2e.ts",
    note: "send, fork, switch; the panel mounts every hook of the family",
  },
  {
    prefix: "src/components/code/",
    layer: "e2e",
    target: "e2e/specs/codeLayout.e2e.ts",
    note: "the code mode's column composition and empty state",
  },
  {
    prefix: "src/components/study/",
    layer: "e2e",
    target: "e2e/specs/studyLayout.e2e.ts",
    note: "the three-column study layout, note opening and column mounting",
  },
  {
    prefix: "src/components/invest/",
    layer: "e2e",
    target: "e2e/specs/investLayout.e2e.ts",
    note: "the workspace mounts; the dividers are driven through real pointer gestures",
  },
  {
    prefix: "src/components/settings/",
    layer: "deployed",
    target: "Settings dialog renders every tab and persists an edit",
    note: "17 tab views; no automated layer mounts the dialog",
  },
  {
    prefix: "src/components/daily/",
    layer: "deployed",
    target: "Quick add and quick todo modals create the note",
    note: "modals are opened by hotkeys and write through the daily engine",
  },
  {
    prefix: "src/components/focus/",
    layer: "deployed",
    target: "Pomodoro focus lock takes over the screen",
    note: "the chip and minute input run inside the focus session",
  },
  {
    prefix: "src/components/projects/",
    layer: "deployed",
    target: "Kanban project board renders and persists a card move",
    note: "the board's drag writes to the project file",
  },
  {
    prefix: "src/components/python/",
    layer: "deployed",
    target: "Python run panel streams output and stops",
    note: "the panel is the only surface of the embedded runner",
  },
  {
    prefix: "src/components/",
    layer: "e2e",
    target: "e2e/specs/app.e2e.ts",
    note: "app chrome: sidebar, editor pane, palette and modals the spec drives",
  },
  {
    prefix: "src/components/SettingsModal.tsx",
    layer: "deployed",
    target: "Settings dialog renders every tab and persists an edit",
    note: "the modal is opened by command; no automated layer mounts it",
  },
  {
    prefix: "src/components/QuickSwitcher.tsx",
    layer: "deployed",
    target: "Quick switcher opens a note",
    note: "an overlay opened by hotkey over the file index",
  },
  {
    prefix: "src/components/useSwitcherChord.ts",
    layer: "deployed",
    target: "Quick switcher opens a note",
    note: "hold-the-chord cycling shared by both switchers; the file switcher exercises it",
  },
  {
    prefix: "src/components/agent/SessionSwitcher.tsx",
    layer: "deployed",
    target: "Session switcher lists project sessions",
    note: "an overlay opened by the Agent region's chord; browser mode has no session records to list",
  },
  {
    prefix: "src/components/ContextMenu.tsx",
    layer: "deployed",
    target: "Context menu performs the note actions",
    note: "right-click actions are pointer-driven and not reachable from the specs",
  },
  {
    prefix: "src/components/JsonFilePane.tsx",
    layer: "deployed",
    target: "Config JSON pane opens and saves",
    note: "the pane mirrors the config editor's save path",
  },
  {
    prefix: "src/code/components/",
    layer: "e2e",
    target: "e2e/specs/codeLayout.e2e.ts",
    note: "the project pane mounts; tree/tab stores are unit-tested separately",
  },
  {
    prefix: "src/code/editor/",
    layer: "e2e",
    target: "e2e/specs/codeLayout.e2e.ts",
    note: "the code editor mounts with the code column",
  },
  {
    prefix: "src/code/term/",
    layer: "e2e",
    target: "e2e/specs/codeLayout.e2e.ts",
    note: "the terminal drawer mounts with the code column",
  },
  {
    prefix: "src/components/study/pdf/types.ts",
    layer: "types",
    target: "types",
    note: "type mirror only; no runtime code to execute",
  },
  {
    prefix: "src/study/pdfWorker.ts",
    layer: "worker",
    target: "worker",
    note: "pdf.js worker entry, loaded by URL when a PDF opens",
  },
];
