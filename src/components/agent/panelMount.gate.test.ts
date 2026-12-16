import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Gate for the panel's mount contract.
 *
 * `AgentPanel` is the only place the panel's scope hooks are mounted and the
 * only place `AgentPanelView` is rendered. The per-conversation behavior
 * (send/edit paths, transcript scroll, model switch, composer handlers) lives
 * in `useAgentConversation`, which the panel mounts once for the main
 * conversation and once for the floating auxiliary popup; every behavior
 * lives in one of those hooks, and the view receives exactly their outputs.
 * Nothing type-checks the *wiring*: a dropped hook call or a prop that still
 * points at an old local keeps compiling while the feature goes inert.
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
const conversation = readFileSync("src/components/agent/useAgentConversation.ts", "utf8");
const view = readFileSync("src/components/agent/AgentPanelView.tsx", "utf8");

/** Hooks mounted by the panel's scope (one instance per scope). */
const PANEL_HOOKS = [
  "useBusySessions",
  "useInteractions",
  "usePanelCatalog",
  "useSessionJobs",
  "useSessionFlow",
  "useSessionBootstrap",
  "useAgentModeRef",
  "useProjectFiles",
  "usePanelStream",
  "usePanelCommands",
  "useAgentConversation",
];

/** Hooks mounted per conversation view (main panel + auxiliary popup). */
const CONVERSATION_HOOKS = [
  "usePromptHistory",
  "useTranscriptScroll",
  "useComposerHandlers",
  "useSendPath",
  "useEditPath",
  "useModelSwitch",
  "useGoal",
];

describe("AgentPanel mounts every behavior hook", () => {
  it.each(PANEL_HOOKS)("%s is imported and called by the panel", (hook) => {
    expect(panel).toMatch(new RegExp(`import[^;]*\\b${hook}\\b[^;]*from`));
    expect(panel).toMatch(new RegExp(`\\b${hook}\\(`));
  });

  it.each(CONVERSATION_HOOKS)("%s is imported and called per conversation", (hook) => {
    expect(conversation).toMatch(new RegExp(`import[^;]*\\b${hook}\\b[^;]*from`));
    expect(conversation).toMatch(new RegExp(`\\b${hook}\\(`));
  });

  it("the panel mounts one conversation hook for the main view and one for the popup", () => {
    // Two live conversations (the panel behind and the side-question popup)
    // must not share a draft, a composer or a scroll position: each view gets
    // its own hook instance.
    expect(panel.split("useAgentConversation(").length - 1).toBe(2);
    expect(panel).toContain("mainConversation = useAgentConversation(");
    expect(panel).toContain("popupConversation = useAgentConversation(");
  });

  it("the panel renders one view, after the hooks that feed it", () => {
    const mounts = panel.split("<AgentPanelView").length - 1;
    expect(mounts).toBe(1);
    const mountAt = panel.indexOf("<AgentPanelView");
    // The conversation hook (composer handlers, scroll, send/edit paths) is
    // wired before the view is rendered; a view above it would lose the keys.
    expect(panel.indexOf("useAgentConversation(")).toBeLessThan(mountAt);
    expect(panel.indexOf("usePanelCommands(")).toBeLessThan(mountAt);
    expect(panel.indexOf("usePanelStream(")).toBeLessThan(mountAt);
    expect(conversation.indexOf("useComposerHandlers(")).toBeLessThan(
      conversation.lastIndexOf("return {"),
    );
    expect(conversation.indexOf("useTranscriptScroll(")).toBeLessThan(
      conversation.lastIndexOf("return {"),
    );
    expect(conversation.indexOf("useSendPath(")).toBeLessThan(conversation.lastIndexOf("return {"));
  });
});

describe("the view receives the hooks' outputs, not local copies", () => {
  it.each([
    "startSession={flow.startSession}",
    "activateConv={flow.activateConv}",
    "stopAgent={stopAgent}",
    "main={mainConversation}",
    "popup={popupConv ? popupConversation : null}",
  ])("%s", (prop) => {
    expect(panel).toContain(prop);
  });

  it.each([
    "send: sendPath.send,",
    "abort: sendPath.abort,",
    "forkFrom: editPath.forkFrom,",
    "onComposerKeyDownCapture,",
    "onComposerPasteCapture,",
    "focusInput,",
  ])("the conversation controller exposes %s", (line) => {
    expect(conversation).toContain(line);
  });

  it("the view forwards the composer handlers to the composer", () => {
    expect(view).toContain("onKeyDownCapture={onComposerKeyDownCapture}");
    expect(view).toContain("onPasteCapture={onComposerPasteCapture}");
  });

  it("the transcript's scroll state travels as one set: the same refs and memory", () => {
    // The scroll hook and the transcript must read the same follow flag, the
    // same last-auto position and the same per-conversation memory; a second
    // copy in the view would disagree after a switch.
    const hookCall = conversation.slice(conversation.indexOf("useTranscriptScroll({"));
    expect(hookCall).toContain("viewMemory,");
    expect(hookCall).toContain("scrollRef,");
    expect(hookCall).toContain("atEndRef,");
    for (const prop of [
      "scrollRef={scrollRef}",
      "viewMemory={viewMemory}",
      "atEndRef={atEndRef}",
      "hostMoves={hostMoves}",
    ]) {
      expect(view).toContain(prop);
    }
    // The single app-wide memory is the one instance; the panel never creates
    // a second one locally.
    expect(panel).toContain("const viewMemory = agentTranscriptViews;");
    expect(panel).not.toContain("createTranscriptViewMemory(");
  });
});
