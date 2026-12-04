import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { treeRowHeight, treeScrollTopForRow } from "./treeMetrics";

/**
 * The file tree's row grid is one number for both sides: FileTree's virtual
 * window arithmetic and the CSS row height it writes as `--code-tree-row-h`.
 * A px value fixed on either side re-opens the original bug — the labels did
 * not follow the code font slider, and simply scaling the font would have
 * clipped 20px labels inside 22px rows and desynchronized the virtual scroll.
 */
describe("treeRowHeight", () => {
  it("keeps the designed 22px row at the default font size", () => {
    expect(treeRowHeight(12.5)).toBe(22);
  });

  it("scales with the code font size", () => {
    expect(treeRowHeight(10)).toBe(18);
    expect(treeRowHeight(13.5)).toBe(24);
    expect(treeRowHeight(16)).toBe(28);
    expect(treeRowHeight(20)).toBe(35);
  });

  it("normalizes bad and out-of-range input like every other code font value", () => {
    expect(treeRowHeight(Number.NaN)).toBe(22);
    expect(treeRowHeight(1)).toBe(18);
    expect(treeRowHeight(99)).toBe(35);
  });

  it("is whole pixels and never shrinks as the font grows", () => {
    let previous = 0;
    for (let size = 10; size <= 20; size += 0.5) {
      const height = treeRowHeight(size);
      expect(Number.isInteger(height)).toBe(true);
      expect(height).toBeGreaterThanOrEqual(previous);
      previous = height;
    }
  });
});

describe("treeScrollTopForRow", () => {
  const PAD = 4;

  it("keeps the row under the viewport top at the same fraction of itself", () => {
    // Row 10.5 (ten rows plus half a row past the padding) at a 22px grid.
    const before = PAD + 10 * 22 + 11;
    const after = treeScrollTopForRow(before, 22, 35, PAD);
    expect((after - PAD) / 35).toBeCloseTo((before - PAD) / 22);
    expect(Math.floor((after - PAD) / 35)).toBe(10);
  });

  it("leaves the position alone when the grid did not change", () => {
    expect(treeScrollTopForRow(123.4, 22, 22, PAD)).toBe(123.4);
  });

  it("clamps inside the top padding instead of extrapolating below zero", () => {
    expect(treeScrollTopForRow(2, 22, 35, PAD)).toBe(2);
    expect(treeScrollTopForRow(-6, 22, 35, PAD)).toBe(0);
    expect(treeScrollTopForRow(0, 22, 35, PAD)).toBe(0);
  });

  it("does not divide by a zero row height", () => {
    expect(treeScrollTopForRow(100, 0, 35, PAD)).toBe(100);
  });
});

describe("FileTree drives both the CSS grid and its arithmetic from one height", () => {
  const source = readFileSync("src/code/components/FileTree.tsx", "utf8");

  it("derives the row height from the code font size", () => {
    expect(source).toContain("treeRowHeight(useAppStore((s) => s.settings.codeFontSize))");
  });

  it("publishes that height to the CSS and lays the virtual spacer out with it", () => {
    expect(source).toContain('"--code-tree-row-h": `${rowHeight}px`');
    expect(source).toContain("PAD * 2 + rows.length * rowHeight");
    expect(source).toContain("translateY(${first * rowHeight}px)");
  });

  it("has no second, fixed row height", () => {
    expect(source).not.toMatch(/ROW_HEIGHT/);
    expect(source).not.toMatch(/height:\s*22/);
  });

  it("re-anchors the scroll when the grid changes", () => {
    expect(source).toContain("treeScrollTopForRow(scrollTopRef.current, previous, rowHeight, PAD)");
  });
});
