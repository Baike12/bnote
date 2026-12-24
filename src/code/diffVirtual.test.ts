import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { FileChange } from "./changes";
import { parseUnifiedDiff } from "./diff";
import {
  DIFF_HEADER_HEIGHT,
  anchoredScrollTop,
  buildDiffGroup,
  captureDiffAnchor,
  diffRowMetrics,
  estimateDiffRowHeight,
  groupScrollTop,
  compileDiffRows,
  hunkLabel,
  layoutDiffRows,
  pruneMeasuredHeights,
  textColumns,
  visibleDiffWindow,
  type DiffGroup,
  type DiffPatchSnapshot,
  type DiffRowMetrics,
  type DiffVirtualRow,
} from "./diffVirtual";

function change(path: string, overrides: Partial<FileChange> = {}): FileChange {
  return { path, kind: "modified", added: 1, removed: 0, origPath: null, ...overrides };
}

function snapshot(id: number, text: string): DiffPatchSnapshot {
  const parsed = parseUnifiedDiff(text);
  const stats = parsed.files.reduce(
    (total, file) => {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.type === "add") total.added += 1;
          else if (line.type === "remove") total.removed += 1;
        }
      }
      return total;
    },
    { added: 0, removed: 0 },
  );
  return { id, loading: false, error: null, parsed, stats };
}

const SIMPLE_PATCH = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,3 +1,3 @@ function demo()",
  " const head = 1;",
  "-const x = 1;",
  "+const x = 2;",
  " const tail = 3;",
].join("\n");

function openGroup(path: string, id: number, patch = SIMPLE_PATCH, sideBySide = false): DiffGroup {
  return buildDiffGroup(change(path), true, snapshot(id, patch), sideBySide);
}

/** Compile the row model and lay it out (width defaults to 0 / unwrapped estimates). */
function lay(
  groups: readonly DiffGroup[],
  measured: ReadonlyMap<string, number> = new Map(),
  fontSize = 12.5,
  width = 0,
) {
  return layoutDiffRows(compileDiffRows(groups), measured, fontSize, width);
}

describe("hunkLabel", () => {
  it("prints the hunk range and the section only when there is one", () => {
    const parsed = parseUnifiedDiff(SIMPLE_PATCH);
    const hunk = parsed.files[0].hunks[0];
    expect(hunkLabel(hunk)).toBe("@@ -1,3 +1,3 @@ function demo()");
    expect(hunkLabel({ ...hunk, section: "" })).toBe("@@ -1,3 +1,3 @@");
  });
});

describe("buildDiffGroup", () => {
  it("keeps a folded file as its header row only", () => {
    const group = buildDiffGroup(change("a.ts"), false, snapshot(1, SIMPLE_PATCH), false);
    expect(group.header).toEqual({ kind: "header", key: "a.ts\u0000head", path: "a.ts" });
    expect(group.open).toBe(false);
    expect(group.body).toEqual([]);
  });

  it("shows a loading message before the patch has parsed", () => {
    const missing = buildDiffGroup(change("a.ts"), true, null, false);
    expect(missing.body).toEqual([
      { kind: "message", key: "a.ts\u0000loading", tone: "empty", reason: "loading" },
    ]);
    const loading = buildDiffGroup(
      change("a.ts"),
      true,
      { id: 4, loading: true, error: null, parsed: null, stats: null },
      false,
    );
    expect(loading.body[0]).toMatchObject({ kind: "message", reason: "loading" });
  });

  it("turns a read error into an error row carrying the message", () => {
    const group = buildDiffGroup(
      change("a.ts"),
      true,
      { id: 7, loading: false, error: "git failed", parsed: null, stats: null },
      false,
    );
    expect(group.body).toEqual([
      { kind: "message", key: "a.ts\u00007\u0000error", tone: "error", text: "git failed" },
    ]);
  });

  it("explains a patch with no hunks as either no text diff or binary/large", () => {
    const empty = parseUnifiedDiff("diff --git a/x.bin b/x.bin\nBinary files differ\n");
    const noText = buildDiffGroup(
      change("x.bin"),
      true,
      { id: 3, loading: false, error: null, parsed: empty, stats: { added: 0, removed: 0 } },
      false,
    );
    expect(noText.body).toEqual([
      {
        kind: "message",
        key: "x.bin\u00003\u0000empty",
        tone: "empty",
        reason: "no-text-diff",
      },
    ]);
    const binary = buildDiffGroup(
      change("x.bin"),
      true,
      { id: 4, loading: false, error: null, parsed: empty, stats: { added: 2, removed: 0 } },
      false,
    );
    expect(binary.body[0]).toMatchObject({ kind: "message", reason: "binary-or-large" });
    const noStats = buildDiffGroup(
      change("x.bin"),
      true,
      { id: 5, loading: false, error: null, parsed: empty, stats: null },
      false,
    );
    expect(noStats.body[0]).toMatchObject({ kind: "message", reason: "no-text-diff" });
  });

  it("flattens hunks into a caption row and one row per line, with patch-scoped keys", () => {
    const first = openGroup("a.ts", 1);
    const kinds = first.body.map((row) =>
      row.kind === "line" ? `${row.kind}:${row.line.type}` : row.kind,
    );
    expect(kinds).toEqual(["hunk", "line:context", "line:remove", "line:add", "line:context"]);
    expect(new Set(first.body.map((row) => row.key)).size).toBe(first.body.length);
    const hunk = first.body[0];
    expect(hunk).toMatchObject({ kind: "hunk", label: "@@ -1,3 +1,3 @@ function demo()" });

    const second = openGroup("a.ts", 2);
    expect(second.header.key).toBe(first.header.key);
    expect(second.body[0].key).not.toBe(first.body[0].key);
  });

  it("counts every file in a multi-file patch's hunks without duplicate keys", () => {
    const patch = [
      SIMPLE_PATCH,
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -10,1 +10,2 @@",
      " keep;",
      "+added;",
    ].join("\n");
    const group = openGroup("multi.ts", 9, patch);
    const hunkRows = group.body.filter((row) => row.kind === "hunk");
    expect(hunkRows).toHaveLength(2);
    expect(new Set(group.body.map((row) => row.key)).size).toBe(group.body.length);
    expect(group.body.filter((row) => row.kind === "line")).toHaveLength(6);
  });

  it("aligns lines into pair rows in the side-by-side view", () => {
    const group = openGroup("a.ts", 1, SIMPLE_PATCH, true);
    expect(group.body.map((row) => row.kind)).toEqual(["hunk", "pair", "pair", "pair"]);
    const modified = group.body[2];
    expect(modified).toMatchObject({ kind: "pair" });
    if (modified.kind === "pair") {
      expect(modified.row.left?.text).toBe("const x = 1;");
      expect(modified.row.right?.text).toBe("const x = 2;");
    }
  });
});

describe("diffRowMetrics and estimates", () => {
  const metrics = diffRowMetrics(12.5);

  it("derives line, hunk and glyph metrics from the clamped font size", () => {
    expect(metrics).toEqual({
      fontSize: 12.5,
      lineHeight: 18.75,
      hunkHeight: 23,
      charWidth: 7.5,
    });
    expect(diffRowMetrics(2).fontSize).toBe(10);
    expect(diffRowMetrics(99).fontSize).toBe(20);
    expect(diffRowMetrics(Number.NaN).fontSize).toBe(12.5);
  });

  it("uses fixed heights for the header, hunk caption and message rows", () => {
    const header: DiffVirtualRow = { kind: "header", key: "h", path: "a.ts" };
    const hunk: DiffVirtualRow = { kind: "hunk", key: "k", label: "@@ -1,1 +1,1 @@" };
    const message: DiffVirtualRow = {
      kind: "message",
      key: "m",
      tone: "empty",
      reason: "loading",
    };
    expect(estimateDiffRowHeight(header, metrics)).toBe(DIFF_HEADER_HEIGHT);
    expect(estimateDiffRowHeight(hunk, metrics)).toBe(metrics.hunkHeight);
    expect(estimateDiffRowHeight(message, metrics)).toBe(50);
  });

  it("counts monospace columns: ASCII, wide glyphs and tab stops", () => {
    expect(textColumns("abc")).toBe(3);
    expect(textColumns("a你b")).toBe(4);
    expect(textColumns("ｆｕｌｌ")).toBe(8);
    expect(textColumns("かな")).toBe(4);
    expect(textColumns("한글")).toBe(4);
    expect(textColumns("😀")).toBe(2);
    expect(textColumns("𠀀")).toBe(2);
    expect(textColumns("a\tb")).toBe(9);
    expect(textColumns("\t")).toBe(8);
    expect(textColumns("12345678\tx")).toBe(17);
    expect(textColumns("")).toBe(0);
  });

  it("estimates unified line rows by wrapped monospace columns", () => {
    const row = (text: string): DiffVirtualRow => ({
      kind: "line",
      key: "l",
      line: { type: "context", text, oldLine: 1, newLine: 1 },
    });
    // At width 0 the estimate is the unwrapped line height.
    expect(estimateDiffRowHeight(row("x".repeat(500)), metrics, 0)).toBe(metrics.lineHeight);
    // Short line: one row regardless of width.
    expect(estimateDiffRowHeight(row("short"), metrics, 500)).toBe(metrics.lineHeight);
    expect(estimateDiffRowHeight(row(""), metrics, 500)).toBe(metrics.lineHeight);
    // Text width = 500 - 12.5 * 7.92 - 12 = 389; 51 glyphs fit per line (389 / 7.5 = 51.87).
    const long = estimateDiffRowHeight(row("x".repeat(51)), metrics, 500);
    expect(long).toBeCloseTo(metrics.lineHeight, 5);
    const wrapped = estimateDiffRowHeight(row("x".repeat(52)), metrics, 500);
    expect(wrapped).toBeCloseTo(metrics.lineHeight * 2, 5);
    // Wide glyphs take two columns.
    expect(estimateDiffRowHeight(row("你".repeat(25)), metrics, 500)).toBeCloseTo(
      metrics.lineHeight,
      5,
    );
    expect(estimateDiffRowHeight(row("你".repeat(26)), metrics, 500)).toBeCloseTo(
      metrics.lineHeight * 2,
      5,
    );
    // A width too small for the gutter still renders one line, not zero/negative.
    expect(estimateDiffRowHeight(row("anything"), metrics, 50)).toBe(metrics.lineHeight);
  });

  it("estimates pair rows as the taller of the two wrapped cells", () => {
    const pair = (left: string | null, right: string | null): DiffVirtualRow => ({
      kind: "pair",
      key: "p",
      row: {
        left: left === null ? null : { type: "remove", text: left, oldLine: 1, newLine: null },
        right: right === null ? null : { type: "add", text: right, oldLine: null, newLine: 1 },
      },
    });
    expect(estimateDiffRowHeight(pair("a", "b"), metrics, 0)).toBe(metrics.lineHeight);
    // Cell text width = 500 / 2 - 12.5 * 3.4 - 12 = 195.5; 26 glyphs fit per line (195.5 / 7.5 = 26.07).
    expect(estimateDiffRowHeight(pair("x".repeat(26), "a"), metrics, 500)).toBeCloseTo(
      metrics.lineHeight,
      5,
    );
    expect(estimateDiffRowHeight(pair("a", "x".repeat(52)), metrics, 500)).toBeCloseTo(
      metrics.lineHeight * 2,
      5,
    );
    expect(estimateDiffRowHeight(pair(null, ""), metrics, 500)).toBe(metrics.lineHeight);
    expect(estimateDiffRowHeight(pair("x".repeat(52), null), metrics, 500)).toBeCloseTo(
      metrics.lineHeight * 2,
      5,
    );
    // A zero glyph advance disables wrapping instead of dividing by zero.
    const noGlyph: DiffRowMetrics = { ...metrics, charWidth: 0 };
    expect(estimateDiffRowHeight(pair("x".repeat(500), "y"), noGlyph, 500)).toBe(
      metrics.lineHeight,
    );
  });
});

describe("compileDiffRows and layoutDiffRows", () => {
  it("lays out nothing for an empty change set", () => {
    const layout = lay([], new Map(), 12.5, 500);
    expect(layout.index.rows).toEqual([]);
    expect(layout.tops.length).toBe(0);
    expect(layout.groups).toEqual([]);
    expect(layout.totalHeight).toBe(0);
    expect(layout.rowIndexByKey.size).toBe(0);
  });

  it("stacks groups, headers and body rows with contiguous offsets", () => {
    const open = openGroup("a.ts", 1);
    const closed = buildDiffGroup(change("b.ts"), false, null, false);
    const layout = lay([open, closed], new Map(), 12.5, 500);
    const hunkHeight = diffRowMetrics(12.5).hunkHeight;
    const lineHeight = diffRowMetrics(12.5).lineHeight;

    expect(layout.groups).toHaveLength(2);
    const first = layout.groups[0];
    expect(first.top).toBe(0);
    expect(first.headerHeight).toBe(DIFF_HEADER_HEIGHT);
    expect(first.bodyTop).toBe(DIFF_HEADER_HEIGHT);
    expect(first.firstRow).toBe(0);
    expect(first.rowCount).toBe(6);
    expect(first.bodyHeight).toBeCloseTo(hunkHeight + lineHeight * 4, 5);
    expect(first.height).toBeCloseTo(first.headerHeight + first.bodyHeight, 5);

    const second = layout.groups[1];
    expect(second.top).toBeCloseTo(first.height, 5);
    expect(second.headerHeight).toBe(DIFF_HEADER_HEIGHT);
    expect(second.bodyHeight).toBe(0);
    expect(second.rowCount).toBe(1);
    expect(second.firstRow).toBe(6);
    expect(layout.totalHeight).toBeCloseTo(second.top + DIFF_HEADER_HEIGHT, 5);

    expect(layout.index.rows[0]).toMatchObject({
      row: open.header,
      groupIndex: 0,
      indexInGroup: 0,
    });
    expect(layout.tops[0]).toBe(0);
    expect(layout.heights[0]).toBe(DIFF_HEADER_HEIGHT);
    expect(layout.index.rows[1]).toMatchObject({
      row: open.body[0],
      groupIndex: 0,
      indexInGroup: 1,
    });
    expect(layout.tops[1]).toBe(DIFF_HEADER_HEIGHT);
    expect(layout.index.rows[6]).toMatchObject({ groupIndex: 1 });
    expect(layout.tops[6]).toBe(second.top);
    for (let i = 1; i < layout.tops.length; i += 1) {
      expect(layout.tops[i]).toBeCloseTo(layout.tops[i - 1] + layout.heights[i - 1], 5);
    }
    expect(layout.rowIndexByKey.get(open.header.key)).toBe(0);
    expect(layout.rowIndexByKey.get(closed.header.key)).toBe(6);
  });

  it("prefers a valid measurement and ignores degenerate ones", () => {
    const group = openGroup("a.ts", 1);
    const measured = new Map<string, number>([
      [group.header.key, 40],
      [group.body[0].key, 60],
      [group.body[1].key, 0],
      [group.body[2].key, Number.NaN],
      [group.body[3].key, -5],
    ]);
    const layout = lay([group], measured, 12.5, 500);
    expect(layout.heights[0]).toBe(40);
    expect(layout.groups[0].headerHeight).toBe(40);
    expect(layout.heights[1]).toBe(60);
    expect(layout.tops[1]).toBe(40);
    expect(layout.heights[2]).toBe(diffRowMetrics(12.5).lineHeight);
    expect(layout.heights[3]).toBe(diffRowMetrics(12.5).lineHeight);
    expect(layout.heights[4]).toBe(diffRowMetrics(12.5).lineHeight);
  });

  it("estimates message rows and side-by-side rows through the compiled model", () => {
    const loading = buildDiffGroup(change("a.ts"), true, null, false);
    const messageLayout = lay([loading], new Map(), 12.5, 500);
    expect(messageLayout.heights[1]).toBe(50);

    const longPatch = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,1 @@",
      `-${"x".repeat(80)}`,
      "+short",
    ].join("\n");
    const side = openGroup("a.ts", 1, longPatch, true);
    const index = compileDiffRows([side]);
    const pairEntry = index.rows[2];
    expect(pairEntry.row.kind).toBe("pair");
    expect(pairEntry.columns).toBe(80);
    const unwrapped = layoutDiffRows(index, new Map(), 12.5, 0);
    expect(unwrapped.heights[2]).toBe(diffRowMetrics(12.5).lineHeight);
    const narrow = layoutDiffRows(index, new Map(), 12.5, 200);
    const wide = layoutDiffRows(index, new Map(), 12.5, 1000);
    const unifiedIndex = compileDiffRows([openGroup("a.ts", 1)]);
    expect(layoutDiffRows(unifiedIndex, new Map(), 12.5, 0).heights[2]).toBe(
      diffRowMetrics(12.5).lineHeight,
    );
    // 200px pane → 45.5px per cell text → 14 rows; 1000px → 445.5px → 2 rows.
    expect(narrow.heights[2]).toBeCloseTo(diffRowMetrics(12.5).lineHeight * 14, 5);
    expect(wide.heights[2]).toBeCloseTo(diffRowMetrics(12.5).lineHeight * 2, 5);
  });

  it("measures a pair row's columns from whichever cell is wider", () => {
    const pairRow = (left: string | null, right: string | null): DiffVirtualRow => ({
      kind: "pair",
      key: `p:${left}:${right}`,
      row: {
        left: left === null ? null : { type: "remove", text: left, oldLine: 1, newLine: null },
        right: right === null ? null : { type: "add", text: right, oldLine: null, newLine: 1 },
      },
    });
    const group: DiffGroup = {
      path: "x.ts",
      open: true,
      change: change("x.ts"),
      header: { kind: "header", key: "x.ts\u0000head", path: "x.ts" },
      body: [pairRow(null, "你你"), pairRow("abcdef", null)],
    };
    const index = compileDiffRows([group]);
    expect(index.rows[0].columns).toBe(0);
    expect(index.rows[1].columns).toBe(4);
    expect(index.rows[2].columns).toBe(6);
  });

  it("passes the pane width to the wrap estimate", () => {
    const patch = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,2 @@",
      ` ${"x".repeat(100)}`,
      "+tail",
    ].join("\n");
    const group = openGroup("a.ts", 1, patch);
    const narrow = lay([group], new Map(), 12.5, 300);
    const wide = lay([group], new Map(), 12.5, 1200);
    expect(narrow.totalHeight).toBeGreaterThan(wide.totalHeight);
    expect(wide.index.rows[2].row.kind).toBe("line");
    expect(wide.heights[2]).toBe(diffRowMetrics(12.5).lineHeight);
    expect(narrow.heights[2]).toBeGreaterThan(wide.heights[2]);
  });
});

describe("visibleDiffWindow", () => {
  /** A group whose header is 28px and whose body lines are each 10px (all measured). */
  function strip(rows: number, path = "a.ts"): DiffGroup {
    const lines = Array.from({ length: rows }, (_, i) => `+line ${i}`);
    const text = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -0,0 +1,${rows} @@`,
      ...lines,
    ].join("\n");
    return openGroup(path, 1, text);
  }

  function measuredLayout(groups: DiffGroup[], bodyHeight: number) {
    const measured = new Map<string, number>();
    for (const group of groups) {
      measured.set(group.header.key, 28);
      for (const row of group.body) {
        measured.set(row.key, row.kind === "hunk" ? 10 : bodyHeight);
      }
    }
    return lay(groups, measured, 12.5, 500);
  }

  it("returns nothing for an empty layout or an empty viewport without overscan", () => {
    expect(visibleDiffWindow(lay([], new Map(), 12.5), 0, 500, 100)).toEqual([]);
    const layout = measuredLayout([strip(5)], 10);
    expect(visibleDiffWindow(layout, 0, 0, 0)).toEqual([]);
    expect(visibleDiffWindow(layout, -50, 0, 0)).toEqual([]);
  });

  it("mounts every row of a small pane and clamps negative overscan to zero", () => {
    const layout = measuredLayout([strip(5)], 10);
    // header 28 + hunk 10 + 5 lines * 10 = 88px total; viewport 100 sees everything.
    const window = visibleDiffWindow(layout, 0, 100, -20);
    expect(window).toEqual([{ groupIndex: 0, bodyStart: 1, bodyEnd: 7 }]);
  });

  it("keeps a group whose body is visible after its header scrolled off", () => {
    const layout = measuredLayout([strip(10)], 10);
    // Header occupies 0..28, hunk 28..38, line rows 10px each starting at 38.
    const window = visibleDiffWindow(layout, 48, 20, 0);
    expect(window).toHaveLength(1);
    const entry = window[0];
    expect(entry.groupIndex).toBe(0);
    // scrollTop 48 → window [48, 68): line rows at 48, 58 are visible (row at 48 is third body line).
    expect(layout.tops[entry.bodyStart] + layout.heights[entry.bodyStart]).toBeGreaterThan(48);
    expect(layout.tops[entry.bodyEnd - 1]).toBeLessThan(68);
    expect(entry.bodyStart).toBeGreaterThan(layout.groups[0].firstRow + 1);
  });

  it("includes a header-only group with an empty body range", () => {
    const layout = measuredLayout([strip(10)], 10);
    // [0, 28) exactly the header height: the hunk starts at 28 and is excluded by top < bottom.
    expect(visibleDiffWindow(layout, 0, 28, 0)).toEqual([
      { groupIndex: 0, bodyStart: 1, bodyEnd: 1 },
    ]);
  });

  it("excludes rows that only touch a window edge and includes the next one", () => {
    const layout = measuredLayout([strip(10)], 10);
    // Row at 38..48 ends exactly at windowTop 48 → excluded; the row at 48 starts the window.
    const after = visibleDiffWindow(layout, 48, 10, 0)[0];
    expect(layout.tops[after.bodyStart]).toBe(48);
    // Window bottom 58: the row at 58 touches the bottom edge → excluded.
    expect(layout.tops[after.bodyEnd - 1]).toBe(48);
    expect(after.bodyEnd - after.bodyStart).toBe(1);
  });

  it("covers all groups between the first and last visible row", () => {
    const first = strip(3, "a.ts");
    const middle = strip(2, "m.ts");
    const last = strip(4, "z.ts");
    const layout = measuredLayout([first, middle, last], 10);
    const window = visibleDiffWindow(layout, 0, layout.totalHeight, 0);
    expect(window.map((entry) => entry.groupIndex)).toEqual([0, 1, 2]);
    expect(window[0].bodyStart).toBe(1);
    expect(window[0].bodyEnd).toBe(layout.groups[0].rowCount);
    expect(window[1].bodyStart).toBe(layout.groups[1].firstRow + 1);
    expect(window[1].bodyEnd).toBe(layout.groups[1].firstRow + layout.groups[1].rowCount);
    expect(window[2].bodyEnd).toBe(layout.tops.length);
  });

  it("clamps a scrollTop past the end to the last rows the browser can show", () => {
    const layout = measuredLayout([strip(10)], 10);
    const window = visibleDiffWindow(layout, 99_999, 20, 0);
    expect(window).toHaveLength(1);
    const lastIndex = window[0].bodyEnd - 1;
    expect(layout.tops[lastIndex] + layout.heights[lastIndex]).toBeCloseTo(layout.totalHeight, 5);
  });

  it("windows a huge change set down to the groups around the viewport", () => {
    const groups: DiffGroup[] = [];
    for (let g = 0; g < 40; g += 1) groups.push(strip(100, `f${g}.ts`));
    const layout = measuredLayout(groups, 10);
    const window = visibleDiffWindow(layout, layout.totalHeight / 2, 500, 200);
    const rendered = window.reduce(
      (count, entry) => count + 1 + (entry.bodyEnd - entry.bodyStart),
      0,
    );
    expect(window.length).toBeGreaterThan(0);
    expect(window.length).toBeLessThan(6);
    expect(rendered).toBeLessThan(120);
    // Every returned group is contiguous and the window covers the viewport.
    for (let i = 1; i < window.length; i += 1) {
      expect(window[i].groupIndex).toBe(window[i - 1].groupIndex + 1);
    }
    const firstIndex =
      window[0].bodyEnd > window[0].bodyStart
        ? window[0].bodyStart
        : layout.groups[window[0].groupIndex].firstRow;
    const lastGroup = layout.groups[window[window.length - 1].groupIndex];
    const lastIndex = Math.max(window[window.length - 1].bodyEnd, lastGroup.firstRow + 1) - 1;
    expect(layout.tops[firstIndex] + layout.heights[firstIndex]).toBeGreaterThan(
      layout.totalHeight / 2 - 200,
    );
    expect(layout.tops[lastIndex]).toBeLessThan(layout.totalHeight / 2 + 700);
  });
});

describe("scroll anchor", () => {
  function layoutOfTwo() {
    const group = openGroup("a.ts", 1);
    const measured = new Map<string, number>();
    measured.set(group.header.key, 30);
    for (const row of group.body) measured.set(row.key, row.kind === "line" ? 20 : 15);
    return { group, layout: lay([group], measured, 12.5, 500) };
  }

  it("captures the row owning the viewport top with its offset", () => {
    const { layout } = layoutOfTwo();
    const first = captureDiffAnchor(layout, 0);
    expect(first).toEqual({ key: layout.index.rows[0].row.key, offset: 0 });
    // Row 1 spans 30..45; at scrollTop 40 it owns the top edge with a -10 offset.
    const inside = captureDiffAnchor(layout, 40);
    expect(inside).toEqual({ key: layout.index.rows[1].row.key, offset: -10 });
    // Exactly at the row boundary the next row owns the edge.
    const next = captureDiffAnchor(layout, 45);
    expect(next).toEqual({ key: layout.index.rows[2].row.key, offset: 0 });
    // Past the end there is no row left.
    expect(captureDiffAnchor(layout, layout.totalHeight + 100)).toBeNull();
    expect(captureDiffAnchor(lay([], new Map(), 12.5), 0)).toBeNull();
  });

  it("restores the anchored row's viewport offset under a new layout", () => {
    const { group, layout } = layoutOfTwo();
    const anchor = { key: layout.index.rows[1].row.key, offset: -10 };
    // The header grew by 20px: the row's top moved from 30 to 50, and keeping
    // its -10 viewport offset moves scrollTop from 40 to 60.
    const measured = new Map<string, number>([[group.header.key, 50]]);
    for (const row of group.body) measured.set(row.key, row.kind === "line" ? 20 : 15);
    const grown = lay([group], measured, 12.5, 500);
    expect(anchoredScrollTop(grown, anchor, 50)).toBe(60);
    // Unknown key (file folded): no adjustment, caller drops the anchor.
    expect(anchoredScrollTop(grown, { key: "gone", offset: 0 }, 100)).toBeNull();
  });

  it("clamps the restored scrollTop into the scrollable range", () => {
    const { layout } = layoutOfTwo();
    // Offset above the viewport top drives desired scrollTop negative → clamped to 0.
    const firstKey = layout.index.rows[0].row.key;
    expect(anchoredScrollTop(layout, { key: firstKey, offset: 100 }, 100)).toBe(0);
    // A short layout (less than a viewport tall) has no scrollable distance.
    expect(anchoredScrollTop(layout, { key: firstKey, offset: 100 }, 5000)).toBe(0);
    // Desired scrollTop past the bottom clamps to totalHeight - viewport.
    const lastIndex = layout.tops.length - 1;
    const lastKey = layout.index.rows[lastIndex].row.key;
    expect(anchoredScrollTop(layout, { key: lastKey, offset: -1000 }, 50)).toBeCloseTo(
      layout.totalHeight - 50,
      5,
    );
    // A negative viewport height counts as zero: the last row's top stays reachable.
    expect(anchoredScrollTop(layout, { key: lastKey, offset: 0 }, -100)).toBeCloseTo(
      layout.tops[lastIndex],
      5,
    );
  });

  it("finds a file's header offset and reports an unknown path", () => {
    const { layout } = layoutOfTwo();
    expect(groupScrollTop(layout, "a.ts")).toBe(0);
    const second = buildDiffGroup(change("b.ts"), false, null, false);
    const combined = lay([openGroup("a.ts", 1), second], new Map(), 12.5, 500);
    expect(groupScrollTop(combined, "b.ts")).toBe(combined.groups[0].height);
    expect(groupScrollTop(combined, "missing.ts")).toBeNull();
  });
});

describe("pruneMeasuredHeights", () => {
  it("drops measurements whose rows left the layout and keeps live ones", () => {
    const group = openGroup("a.ts", 1);
    const layout = lay([group], new Map(), 12.5, 500);
    const measured = new Map<string, number>([
      [layout.index.rows[0].row.key, 30],
      [layout.index.rows[1].row.key, 25],
      ["stale-key", 10],
    ]);
    pruneMeasuredHeights(measured, layout.index.rows);
    expect([...measured.keys()].sort()).toEqual(
      [layout.index.rows[0].row.key, layout.index.rows[1].row.key].sort(),
    );
    pruneMeasuredHeights(measured, []);
    expect(measured.size).toBe(0);
  });
});

describe("the CSS geometry agrees with the estimates", () => {
  const css = fs.readFileSync(path.resolve(__dirname, "../styles/code-panel.css"), "utf8");
  const rule = (selector: string): string => {
    const start = css.indexOf(`${selector} {`);
    expect(start, `missing rule ${selector}`).toBeGreaterThanOrEqual(0);
    const end = css.indexOf("}", start);
    return css.slice(start, end);
  };

  it("locks the header height and the body line height the layout starts from", () => {
    expect(rule(".code-change-head")).toContain(`height: ${DIFF_HEADER_HEIGHT}px`);
    expect(rule(".code-diff-body")).toMatch(/line-height:\s*1\.5;/);
    expect(rule(".code-diff-body")).toContain("overflow-anchor: none");
  });

  it("makes the body rows absolutely positioned inside the virtual layout box", () => {
    expect(rule(".code-change-body")).toContain("position: relative");
    expect(rule(".code-change-body > *")).toContain("position: absolute");
    expect(rule(".code-change")).toContain("position: absolute");
  });
});
