import { $, $$, browser, expect } from "@wdio/globals";

/**
 * Study mode's three-column composition and the notes column's file flow.
 *
 * Study mode is its own shape (agent | content | notes) and the notes column
 * is the real vault editor: opening a file from the tree must land in the
 * right column while the assistant and the content column keep their mounts.
 * The parked/unparked switch is the other half of that contract: `StudyLayout`
 * stays mounted in every shape (the content column may hold a parsed PDF or a
 * live web page), so entering study mode must reveal it without a remount.
 *
 * Entering a mode closes the vault tree (`toggleMode`), so the tree is
 * revealed through the palette command — the same visible path a user takes.
 * The DOM classes asserted here are the layout's public contract (see
 * `layoutComposition.gate.test.ts`); bytes on disk are the app.e2e.ts layer.
 */

async function columnWidth(selector: string): Promise<number> {
  return browser.execute((sel: string) => {
    const el = document.querySelector(sel);
    return el ? Math.round(el.getBoundingClientRect().width) : -1;
  }, selector);
}

async function notesText(): Promise<string> {
  return browser.execute(() => {
    const el = document.querySelector(".study-right .cm-content");
    return el?.textContent ?? "";
  });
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

describe("study layout", () => {
  before(async () => {
    await browser.waitUntil(async () => await $(".app-sidebar").isExisting(), {
      timeoutMsg: "app never booted",
    });
    // Enter study mode through the real global binding.
    await browser.keys(["Meta", "Shift", "s"]);
    await browser.waitUntil(
      async () => {
        const layout = await $(".study-layout");
        if (!(await layout.isExisting())) return false;
        return !((await layout.getAttribute("class")) ?? "").includes("parked");
      },
      { timeoutMsg: "study layout never left the parked state" },
    );
    await revealSidebar();
  });

  it("mounts the agent, content and notes columns with a divider on each edge", async () => {
    // The agent column receives the panel through the workspace portal.
    await $(".study-left .agent-panel").waitForExist();
    await $(".content-pane").waitForExist();
    await $(".study-right").waitForExist();
    await $(".resizer-agent").waitForExist();
    await $(".resizer-content").waitForExist();

    // Every column is laid out with real width: a zero-width column is the
    // "mounted but invisible" failure the classes alone cannot catch.
    for (const selector of [".study-left", ".content-pane", ".study-right"]) {
      expect(await columnWidth(selector)).toBeGreaterThan(0);
    }
  });

  it("opens a vault note in the notes column", async () => {
    await $('.tree-row[data-path="Welcome.md"]').click();
    await browser.waitUntil(async () => (await notesText()).includes("Welcome to bnote"), {
      timeoutMsg: "the notes column never showed Welcome.md",
    });
    expect(await $(".study-notes-title").getText()).toBe("Welcome");
    // The assistant and the content column stayed mounted across the switch.
    expect(await $(".study-left .agent-panel").isExisting()).toBe(true);
    expect(await $(".content-pane").isExisting()).toBe(true);
  });

  it("expands a folder lazily and opens its note, again in the same column", async () => {
    await $('.tree-row[data-path="Notes"]').click();
    await browser.waitUntil(
      async () => await $('.tree-row[data-path="Notes/Second.md"]').isExisting(),
      { timeoutMsg: "the Notes folder never expanded" },
    );
    await $('.tree-row[data-path="Notes/Second.md"]').click();
    await browser.waitUntil(async () => (await notesText()).includes("Second"), {
      timeoutMsg: "the notes column never showed Notes/Second.md",
    });
    expect(await $(".study-notes-title").getText()).toBe("Second");
  });

  it("keeps exactly one agent, one content column and one notes editor", async () => {
    // Re-parenting through the workspace portal is only correct if the panel
    // is mounted once; a second copy would double-render the same session.
    expect((await $$(".study-left .agent-panel")).length).toBe(1);
    expect((await $$(".content-pane")).length).toBe(1);
    expect((await $$(".study-right .cm-content")).length).toBe(1);
  });
});
