import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Gate for the composer's key routing.
 *
 * The composer is a real CodeMirror editor carrying the notes area's vim
 * engine. The panel's own keys (send, the completion popup, the history walk)
 * must be taken in the **capture phase of the host**, before the editor's own
 * keymap sees them; routing them in the bubble phase or inside a CM keymap
 * lets a vim motion consume Enter, and every key the panel does not route must
 * reach the editor untouched.
 *
 * Root-cause class: a routing change that still compiles (a handler moved from
 * `onKeyDownCapture` to `onKeyDown`, an action taken without preventing the
 * editor's default). The rule module (`composerKeys.ts`) is unit-tested; this
 * gate locks the wiring around it.
 */

const composer = readFileSync("src/components/agent/AgentComposer.tsx", "utf8");
const handlers = readFileSync("src/components/agent/useComposerHandlers.ts", "utf8");
const panel = readFileSync("src/components/agent/AgentPanel.tsx", "utf8");
const conversation = readFileSync("src/components/agent/useAgentConversation.ts", "utf8");
const view = readFileSync("src/components/agent/AgentPanelView.tsx", "utf8");

describe("the composer routes its keys in the capture phase", () => {
  it("the host takes the capture phase and passes the routed handler through", () => {
    // One host element, one capture listener: `onKeyDownCapture` is the prop
    // the panel hands down and the wrapper attaches unchanged.
    expect(composer).toContain("onKeyDownCapture: (event: KeyboardEvent<HTMLDivElement>) => void");
    expect(composer.split("onKeyDownCapture={onKeyDownCapture}").length).toBe(2);
    // No bubble-phase twin and no second Enter binding in the editor: the
    // panel's keys must not be handled twice (once by the editor, once here).
    expect(composer).not.toMatch(/onKeyDown=\{/);
    expect(composer).not.toMatch(/key\s*===\s*"Enter"/);
  });

  it("the panel builds the handler from the rule module and mounts it on the view", () => {
    expect(conversation).toContain("useComposerHandlers({");
    // The controller hands the handlers to the view through the conversation
    // object; the panel passes the main/popup controllers to the one view.
    expect(panel).toContain("main={mainConversation}");
    expect(panel).toContain("popup={popupConv ? popupConversation : null}");
    expect(conversation).toContain("onComposerKeyDownCapture,");
    expect(conversation).toContain("onComposerPasteCapture,");
    expect(view).toContain("onKeyDownCapture={onComposerKeyDownCapture}");
    expect(view).toContain("onPasteCapture={onComposerPasteCapture}");
    expect(view).toContain("<AgentComposer");
    // The view forwards the capture prop; it does not invent a second handler.
    expect(view).not.toMatch(/onKeyDown=\{/);
  });

  it("a routed action stops before the editor, an unrouted key passes through", () => {
    // `pass` is the escape hatch: the event continues into CodeMirror/vim.
    const passAt = handlers.indexOf('if (action === "pass") return;');
    const preventAt = handlers.indexOf("e.preventDefault();");
    expect(passAt).toBeGreaterThan(-1);
    expect(preventAt).toBeGreaterThan(passAt);
    expect(handlers).toContain("e.stopPropagation();");
    // The decision is the rule module's, computed before anything is taken.
    expect(handlers.indexOf("composerKeyAction({")).toBeGreaterThan(-1);
    expect(handlers.indexOf("composerKeyAction({")).toBeLessThan(preventAt);
  });

  it("normal/visual vim modes keep the arrows for their motions", () => {
    // History walk only when the box holds no text and the editor would take
    // the arrow; in normal mode ↑ is vim's k.
    expect(handlers).toContain('const edits = !vim || composerRef.current?.mode() === "insert";');
    // "Empty" is the prompt, read from the editor: the attachment row's
    // tokens are images, not text (the mirror is a render behind).
    expect(handlers).toContain("prompt = composer ? composer.text() : stripImageTokens(input);");
    expect(handlers).toContain('empty: prompt === ""');
  });

  it("the prompt is read only behind the doc gate (motions and typing never scan the document)", () => {
    const gateAt = handlers.indexOf("composerKeyNeedsDoc({");
    const promptAt = handlers.indexOf("composer.text()");
    expect(gateAt).toBeGreaterThan(-1);
    expect(promptAt).toBeGreaterThan(gateAt);
    expect(handlers).toContain("if (e.defaultPrevented) return;");
  });
});
