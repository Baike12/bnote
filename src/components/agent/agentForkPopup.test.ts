import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Contract for the mid-conversation side-question popup.
 *
 * An auxiliary (forked) session is not another view of the main panel: it
 * floats in the bottom-right corner at half the panel's width and height
 * (`.agent-fork-pop`, inside the positioned `.agent-panel`), leaving the main
 * conversation visible behind it. Esc collapses it, and the existing
 * fork-session shortcut only focuses an open popup instead of forking again.
 */
const panel = readFileSync("src/components/agent/AgentPanel.tsx", "utf8");
const view = readFileSync("src/components/agent/AgentPanelView.tsx", "utf8");
const popup = readFileSync("src/components/agent/AgentForkPopup.tsx", "utf8");
const commands = readFileSync("src/components/agent/usePanelCommands.ts", "utf8");
const editPath = readFileSync("src/components/agent/useEditPath.ts", "utf8");
const flow = readFileSync("src/components/agent/useSessionFlow.ts", "utf8");
const css = readFileSync("src/styles/agent-panel.css", "utf8");
const layoutCss = readFileSync("src/styles/study.css", "utf8");

function rule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf("}", start));
}

describe("the side-question popup floats at the golden ratio in the bottom-right corner", () => {
  it("is anchored to the panel's bottom-right at 61.8% width and 61.8% height", () => {
    const pop = rule(css, ".agent-fork-pop");
    expect(pop).toMatch(/position:\s*absolute;/);
    expect(pop).toMatch(/right:\s*0;/);
    expect(pop).toMatch(/bottom:\s*0;/);
    expect(pop).toMatch(/width:\s*61\.8%;/);
    expect(pop).toMatch(/height:\s*61\.8%;/);
    expect(pop).toMatch(/z-index:\s*\d+;/);
    // Its containing block is the assistant panel column itself.
    expect(rule(layoutCss, ".agent-panel")).toMatch(/position:\s*relative;/);
  });

  it("the panel renders it only while a popup conversation exists", () => {
    expect(panel).toContain("popup={popupConv ? popupConversation : null}");
    expect(panel).toContain("main={mainConversation}");
    expect(view).toContain("{popup?.conv && (");
    expect(view).toContain("<AgentForkPopup");
    expect(view).toContain(
      "holdEscape={Boolean(popup.suggestTrigger && popup.suggestItems.length > 0)}",
    );
  });
});

describe("the popup collapses on Esc and is refocused by the fork shortcut", () => {
  it("Esc in the popup closes it", () => {
    expect(popup).toContain('if (event.key !== "Escape") return false;');
    expect(popup).toContain("onClose();");
    expect(popup).toContain('title="收起弹窗 (Esc)"');
  });

  it("the fork shortcut focuses an open popup, otherwise forks from the main conversation", () => {
    const focusAt = commands.indexOf("if (popupOpen) {\n          focusPopup();");
    const forkAt = commands.indexOf("forkFrom(activeConv.entries.length - 1);");
    expect(focusAt).toBeGreaterThan(-1);
    expect(forkAt).toBeGreaterThan(focusAt);
  });

  it("opening a popup hands it the keyboard in insert mode", () => {
    expect(panel).toContain("popupConversation.focusInput();");
    expect(panel).toContain("popupConversation.composerRef.current?.enterInsert();");
    expect(panel).toContain("focusPopup: popupConversation.focusInput");
  });

  it("the slash-command shortcut invokes the skill picker in the open popup's composer", () => {
    // While the auxiliary popup is open it owns the keyboard: Mod-/ must
    // insert the slash and open the picker in the popup's box, never in the
    // main composer behind it.
    expect(panel).toContain("openPopupSlashCommands: popupConversation.openSlashCommands");
    expect(panel).toContain("popupSuggestTrigger: popupConversation.suggestTrigger");
    const slashAt = commands.indexOf('case "slash-command":');
    const popupBranchAt = commands.indexOf("if (popupOpen) {", slashAt);
    const popupOpenAt = commands.indexOf("openPopupSlashCommands();", slashAt);
    const mainOpenAt = commands.indexOf("openSlashCommands();", slashAt);
    expect(slashAt).toBeGreaterThan(-1);
    expect(popupBranchAt).toBeGreaterThan(slashAt);
    expect(popupOpenAt).toBeGreaterThan(popupBranchAt);
    expect(mainOpenAt).toBeGreaterThan(popupOpenAt);
    // Pressing it again while the popup's picker is open only refocuses it.
    expect(commands.slice(slashAt, popupOpenAt)).toContain("focusPopup()");
  });
});

describe("forked sessions route into the popup, leaving the main panel in place", () => {
  it("forking opens the new conversation in the popup without switching the main panel", () => {
    expect(editPath).toContain("openForked(conv.key);");
    expect(editPath).not.toContain("setActiveKey(conv.key)");
  });

  it("auxiliary conversations activate the popup; main and subagent conversations stay in the panel", () => {
    expect(flow).toContain("if (conv && conv.parent && !conv.agent) setPopupKey(key);");
    expect(flow).toContain("else setActiveKey(key);");
    // Restoring a family with an auxiliary anchor opens it in the popup while
    // the root stays in the main panel.
    expect(flow).toContain("setPopupKey(focusKey);");
  });
});
