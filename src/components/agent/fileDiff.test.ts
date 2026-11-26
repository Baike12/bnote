import { describe, expect, it } from "vitest";
import { diffCounts, lineDiff } from "./fileDiff";

/**
 * The edit card's diff rows: the tool's old/new strings are the whole edit, so
 * the card can draw exactly what changed without asking the disk for a patch.
 */

describe("lineDiff", () => {
  it("keeps the changed line with its old and new numbers", () => {
    const rows = lineDiff("a\nb\nc", "a\nB\nc");
    expect(rows.map((r) => [r.kind, r.oldLine, r.newLine, r.text])).toEqual([
      ["context", 1, 1, "a"],
      ["remove", 2, null, "b"],
      ["add", null, 2, "B"],
      ["context", 3, 3, "c"],
    ]);
  });

  it("reads a pure append as additions", () => {
    const rows = lineDiff("a", "a\nb\nc");
    expect(rows.map((r) => r.kind)).toEqual(["context", "add", "add"]);
    expect(rows.slice(1).map((r) => r.newLine)).toEqual([2, 3]);
  });

  it("reads a pure deletion as removals", () => {
    const rows = lineDiff("a\nb\nc", "a\nc");
    expect(rows.map((r) => [r.kind, r.oldLine])).toEqual([
      ["context", 1],
      ["remove", 2],
      ["context", 3],
    ]);
  });

  it("returns nothing when the text did not change", () => {
    expect(lineDiff("same\ntext", "same\ntext")).toEqual([]);
  });

  it("trims context to the window around each change", () => {
    const before = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const after = before.replace("line 20", "line twenty");
    const rows = lineDiff(before, after, 2);
    expect(rows.map((r) => r.kind)).toEqual([
      "context",
      "context",
      "remove",
      "add",
      "context",
      "context",
    ]);
    // Context rows carry the file's own numbering, not the window's.
    expect(rows[0].oldLine).toBe(18);
    expect(rows[rows.length - 1].oldLine).toBe(22);
  });

  it("degrades a huge rewrite to remove-all then add-all", () => {
    const before = Array.from({ length: 900 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 900 }, (_, i) => `new ${i}`).join("\n");
    const rows = lineDiff(before, after, 0);
    expect(rows.length).toBeGreaterThan(0);
    const firstAdd = rows.findIndex((r) => r.kind === "add");
    expect(rows.slice(0, firstAdd).every((r) => r.kind === "remove")).toBe(true);
    expect(rows.slice(firstAdd).every((r) => r.kind === "add")).toBe(true);
  });

  it("counts the rows a card shows as +N −M", () => {
    expect(diffCounts("a\nb\nc", "a\nB\nc")).toEqual({ added: 1, removed: 1 });
    expect(diffCounts("a", "a\nb")).toEqual({ added: 1, removed: 0 });
    expect(diffCounts("a\nb", "a")).toEqual({ added: 0, removed: 1 });
    expect(diffCounts("a", "a")).toEqual({ added: 0, removed: 0 });
  });

  it("treats an empty side as a whole-file add or remove", () => {
    expect(lineDiff("", "a\nb").map((r) => r.kind)).toEqual(["add", "add"]);
    expect(lineDiff("a\nb", "").map((r) => r.kind)).toEqual(["remove", "remove"]);
  });
});
