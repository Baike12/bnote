import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CODE_FONT_DEFAULT, CODE_FONT_MAX, CODE_FONT_MIN, normalizeCodeFontSize } from "./fontSize";

const PANEL_CSS = fs.readFileSync(path.resolve(__dirname, "../styles/code-panel.css"), "utf8");

/** The declarations of one rule, by its exact selector. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return PANEL_CSS.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

/**
 * The code pane's font size is one persisted number shared by the code editor,
 * the JSON editor and the terminal; a hand-edited config must never put a
 * broken value into a CSS variable or an xterm option.
 */
describe("the code pane font size", () => {
  it("falls back to the default for missing or non-numeric data", () => {
    for (const bad of [undefined, null, "15", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(normalizeCodeFontSize(bad), String(bad)).toBe(CODE_FONT_DEFAULT);
    }
  });

  it("clamps into the supported range", () => {
    expect(normalizeCodeFontSize(1)).toBe(CODE_FONT_MIN);
    expect(normalizeCodeFontSize(99)).toBe(CODE_FONT_MAX);
  });

  it("snaps to a half pixel, so the slider readout and the persisted value agree", () => {
    expect(normalizeCodeFontSize(13.24)).toBe(13);
    expect(normalizeCodeFontSize(13.26)).toBe(13.5);
  });

  it("is idempotent", () => {
    const once = normalizeCodeFontSize(15.5);
    expect(normalizeCodeFontSize(once)).toBe(once);
  });
});

/**
 * The project / session rail is read beside the code, so it shares the code
 * pane's font size. The failure this locks: the rail used fixed px sizes and
 * stayed behind when the slider moved — the base now comes from the variable
 * and every secondary size is an em of it.
 */
describe("the project / session rail follows the code font size", () => {
  it("takes its base size from the shared code-pane variable", () => {
    expect(rule(".code-projects")).toContain("font-size: var(--code-pane-font-size");
  });

  it("keeps every rail text size relative to that base", () => {
    const selectors = [
      ".cp-time",
      ".cp-attention",
      ".cp-confirm-label",
      ".cp-section-title",
      ".cp-search",
      ".cp-empty",
      ".cp-more",
      ".code-projects-foot .cp-label",
      ".cp-avatar",
    ];
    for (const selector of selectors) {
      expect(rule(selector), selector).toMatch(/font-size: [\d.]+em/);
    }
  });

  it("does not pin the row text to a fixed px size", () => {
    const rows = PANEL_CSS.match(/\.cp-action,\s*\.cp-row\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rows).not.toMatch(/font-size/);
  });
});

/**
 * The file tree is read beside the code too. The failure this locks: its
 * labels sat on a fixed 12.5px (and the virtual rows on a fixed 22px) while
 * the rail beside it scaled, so the slider left the tree behind. The row
 * height is a variable because FileTree's virtual window does arithmetic with
 * the same number (see treeMetrics.test.ts).
 */
describe("the file tree follows the code font size", () => {
  it("takes its base size from the shared code-pane variable", () => {
    expect(rule(".code-tree-drawer")).toContain("font-size: var(--code-pane-font-size");
  });

  it("sizes rows and icons from the grid variables, not fixed px", () => {
    expect(rule(".code-tree-row")).toMatch(/height:\s*var\(--code-tree-row-h/);
    expect(rule(".code-tree-row")).toContain("font-size: inherit");
    expect(rule(".tree-icon")).toMatch(/width:\s*[\d.]+em/);
    expect(rule(".tree-icon")).toMatch(/height:\s*[\d.]+em/);
  });

  it("keeps the secondary tree text relative to that base", () => {
    for (const selector of [".code-tree-status", ".code-tree-empty", ".code-tree-note"]) {
      expect(rule(selector), selector).toMatch(/font-size: [\d.]+em/);
    }
  });
});
