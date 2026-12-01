// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The DOM half of read-only highlighting. `codeHighlight.test.ts` runs in node
 * and therefore never reaches the stylesheet mount; this file locks the two
 * things that only exist with a document:
 *
 *   - the palette's generated rules are appended to the document head exactly
 *     once, so many code blocks share one `<style>` and a theme switch (which
 *     the rules read through CSS variables) still applies;
 *   - the HTML cache is bounded: a long agent session cannot grow it without
 *     end, and the oldest block is the one dropped.
 *
 * Each test imports the module fresh: both behaviors live in module-level
 * state, and sharing it would make one test decide the other's result.
 */

async function freshHighlight(): Promise<typeof import("./codeHighlight")> {
  vi.resetModules();
  return await import("./codeHighlight");
}

beforeEach(() => {
  document.head.querySelectorAll("style[data-bnote-highlight]").forEach((el) => el.remove());
});

describe("mounting the palette's CSS", () => {
  it("appends one stylesheet holding the highlight rules, however many blocks render", async () => {
    const { highlightCodeHtml } = await freshHighlight();
    expect(await highlightCodeHtml("const a = 1;", "ts")).toContain("<span");

    const styles = document.head.querySelectorAll("style[data-bnote-highlight]");
    expect(styles).toHaveLength(1);
    expect(styles[0]?.textContent).toContain("--tok-");

    await highlightCodeHtml("print(1)", "py");
    expect(document.head.querySelectorAll("style[data-bnote-highlight]")).toHaveLength(1);
  });
});

describe("the HTML cache bound", () => {
  it("drops the oldest entry once more than 200 distinct blocks were highlighted", async () => {
    const { highlightCodeHtml } = await freshHighlight();
    const deleteSpy = vi.spyOn(Map.prototype, "delete");
    try {
      for (let i = 0; i < 201; i++) {
        expect(await highlightCodeHtml(`# note ${i}`, "yaml")).toBeTruthy();
      }
      // The cap is a hard bound, not a hint: crossing 200 evicts the oldest
      // block (the first one inserted).
      const evicted = deleteSpy.mock.calls.map(([key]) => String(key));
      expect(evicted.some((key) => key.endsWith("# note 0"))).toBe(true);
    } finally {
      deleteSpy.mockRestore();
    }
  });
});
