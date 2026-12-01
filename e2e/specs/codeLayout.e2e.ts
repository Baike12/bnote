import { $, $$, browser, expect } from "@wdio/globals";

/**
 * Code mode's column composition, driven through the command palette.
 *
 * `view.toggle-code-mode` is deliberately unbound (⌘⇧C means "insert code
 * block" in the notes region), so the palette is the real entry point. Code
 * mode adds a fourth column (projects and sessions) to the study shape and
 * keeps its own widths; with no project open the content column shows the
 * empty state, which is exactly the wiring this spec can prove without a
 * repository on disk.
 *
 * Opening a file in a code project and its tabs needs a real project root,
 * which the fixture workspace does not seed and the native directory dialog
 * cannot be driven here; that flow stays with the code store's integration
 * tests and the nightly manual pass.
 */

async function notesText(): Promise<string> {
  return browser.execute(
    () => document.querySelector(".study-right .cm-content")?.textContent ?? "",
  );
}

/** Reveal the vault tree when the current mode hid it; idempotent. */
async function revealSidebar(): Promise<void> {
  if (await $(".app-sidebar").isExisting()) return;
  await browser.keys(["Meta", "p"]);
  await $(".switcher-input").waitForDisplayed();
  const row = await $('//div[contains(@class,"switcher-row")][contains(.,"显示/隐藏侧边栏")]');
  await row.waitForExist();
  await row.click();
  await browser.waitUntil(async () => await $(".app-sidebar").isExisting(), {
    timeoutMsg: "the vault tree never appeared",
  });
}

describe("code layout", () => {
  before(async () => {
    await browser.waitUntil(async () => await $(".app-sidebar").isExisting(), {
      timeoutMsg: "app never booted",
    });
    await browser.keys(["Meta", "p"]);
    const palette = await $(".switcher-input");
    await palette.waitForDisplayed();
    // The row runs on mousedown; WebDriver's click fires the full sequence.
    const row = await $('//div[contains(@class,"switcher-row")][contains(.,"代码模式")]');
    await row.waitForExist();
    await row.click();
    await browser.waitUntil(async () => await $(".code-layout").isExisting(), {
      timeoutMsg: "code layout never appeared",
    });
    await revealSidebar();
  });

  it("mounts projects, agent, code and notes in one row of columns", async () => {
    await $(".code-projects").waitForExist();
    await $(".study-left .agent-panel").waitForExist();
    await $(".content-pane.code-mode-content").waitForExist();
    await $(".study-right").waitForExist();
    // One divider after each of the first three columns.
    expect((await $$(".code-layout > .study-resizer")).length).toBe(3);
  });

  it("shows the empty project state in the content column, not the notes editor", async () => {
    await $(".code-empty-page").waitForExist();
    expect(await $(".code-empty-title").getText()).toContain("代码项目");
    // With no project open the note editor in the right column is still the
    // vault's editor: code mode does not replace the notebook surface.
    expect(await $(".study-right .cm-content").isExisting()).toBe(true);
  });

  it("still opens vault notes in the right column", async () => {
    await $('.tree-row[data-path="Welcome.md"]').click();
    await browser.waitUntil(async () => (await notesText()).includes("Welcome to bnote"), {
      timeoutMsg: "the notes column never showed Welcome.md",
    });
    expect((await $$(".content-pane")).length).toBe(1);
  });
});
