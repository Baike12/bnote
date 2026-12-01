import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Gate for the panel's mount contract.
 *
 * `AgentPanel` is the only place the panel's hooks are mounted and the only
 * place `AgentPanelView` is rendered. Every behavior the panel owns (session
 * flow, the stream reducer, send/edit paths, transcript scroll, model switch,
 * the composer handlers) lives in one of those hooks, and the view receives
 * exactly their outputs. Nothing type-checks the *wiring*: a dropped hook call
 * or a prop that still points at an old local keeps compiling while the
 * feature goes inert (the keyboard stops single-writer, the transcript stops
 * following, a command loses its action).
 *
 * The gate reads the source and locks the contract:
 *
 *   hooks imported  ⇒  hooks called  ⇒  outputs passed to the one <AgentPanelView>
 *
 * It fails when a hook is removed from the mount, when the view is rendered
 * twice, when the composer handlers are no longer the view's, and when the
 * panel renders before the hooks that feed it.
 */

const panel = readFileSync("src/components/agent/AgentPanel.tsx", "utf8");

/** The hooks the panel's behavior is assembled from, as the component calls them. */
const HOOKS = [
  "useBusySessions",
  "useInteractions",
  "usePanelCatalog",
  "useSessionJobs",
  "useSessionFlow",
  "useSessionBootstrap",
  "useAgentModeRef",
  "useProjectFiles",
  "usePromptHistory",
  "useTranscriptScroll",
  "usePanelStream",
  "useComposerHandlers",
  "useSendPath",
  "useEditPath",
  "usePanelCommands",
  "useModelSwitch",
];

describe("AgentPanel mounts every behavior hook", () => {
  it.each(HOOKS)("%s is imported and called", (hook) => {
    expect(panel).toMatch(new RegExp(`import[^;]*\\b${hook}\\b[^;]*from`));
    expect(panel).toMatch(new RegExp(`\\b${hook}\\(`));
  });

  it("the panel renders one view, after the hooks that feed it", () => {
    const mounts = panel.split("<AgentPanelView").length - 1;
    expect(mounts).toBe(1);
    const mountAt = panel.indexOf("<AgentPanelView");
    // The composer handlers are the last pieces wired before the return; a
    // view rendered above them would lose the send keys.
    expect(panel.indexOf("useComposerHandlers(")).toBeLessThan(mountAt);
    expect(panel.indexOf("useTranscriptScroll(")).toBeLessThan(mountAt);
    expect(panel.indexOf("useSendPath(")).toBeLessThan(mountAt);
  });
});

describe("the view receives the hooks' outputs, not local copies", () => {
  it.each([
    "send={sendPath.send}",
    "startSession={flow.startSession}",
    "activateConv={flow.activateConv}",
    "forkFrom={editPath.forkFrom}",
    "stopAgent={stopAgent}",
    "onComposerKeyDownCapture={onComposerKeyDownCapture}",
    "onComposerPasteCapture={onComposerPasteCapture}",
  ])("%s", (prop) => {
    expect(panel).toContain(prop);
  });

  it("the transcript's scroll state travels as one set: the same refs and memory", () => {
    // The scroll hook and the transcript must read the same follow flag, the
    // same last-auto position and the same per-conversation memory; a second
    // copy in the view would disagree after a switch.
    for (const prop of [
      "scrollRef={scrollRef}",
      "viewMemory={viewMemory}",
      "atEndRef={atEndRef}",
      "hostMoves={hostMoves}",
    ]) {
      expect(panel).toContain(prop);
    }
    // The single app-wide memory is the one instance; the panel never creates
    // a second one locally.
    expect(panel).toContain("const viewMemory = agentTranscriptViews;");
    expect(panel).not.toContain("createTranscriptViewMemory(");
  });
});
