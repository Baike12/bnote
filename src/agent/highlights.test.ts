import { describe, expect, it } from "vitest";
import {
  codeFingerprint,
  highlightFilePath,
  htmlHighlights,
  MAX_HIGHLIGHTS,
  mergeHighlights,
  newHighlightId,
  normalizeAgentHighlights,
  parseAgentHighlightFile,
  type AgentHighlight,
} from "./highlights";

function highlight(over: Partial<AgentHighlight> = {}): AgentHighlight {
  return {
    id: "hl-1",
    target: { kind: "md", entry: 0, step: 0 },
    quote: "带权最小二乘",
    prefix: "说明:",
    suffix: "的推导",
    offset: 12,
    createdAt: 1000,
    ...over,
  };
}

describe("normalizeAgentHighlights", () => {
  it("keeps a valid list as it is", () => {
    const list = [highlight(), highlight({ id: "hl-2", target: { kind: "html", code: "10:abc" } })];
    expect(normalizeAgentHighlights(list)).toEqual(list);
  });

  it("drops anything that is not a usable anchor", () => {
    const raw = [
      null,
      "text",
      { id: "", quote: "x", target: { kind: "md", entry: 0, step: 0 } },
      { id: "a", quote: "   ", target: { kind: "md", entry: 0, step: 0 } },
      { id: "b", quote: "x", target: null },
      { id: "c", quote: "x", target: { kind: "md", entry: -1, step: 0 } },
      { id: "d", quote: "x", target: { kind: "md", entry: 0, step: 1.5 } },
      { id: "e", quote: "x", target: { kind: "html", code: "" } },
      { id: "f", quote: "x", target: { kind: "other" } },
    ];
    // Non-string quote, id or a non-finite offset are not anchors either.
    expect(
      normalizeAgentHighlights([
        { id: 5, quote: "x", target: { kind: "md", entry: 0, step: 0 } },
        { id: "q", quote: 5, target: { kind: "md", entry: 0, step: 0 } },
      ]),
    ).toEqual([]);
    expect(normalizeAgentHighlights(raw)).toEqual([]);
    expect(normalizeAgentHighlights("nope")).toEqual([]);
  });

  it("drops duplicates and fills in missing optional fields", () => {
    const list = normalizeAgentHighlights([
      { id: "a", quote: "x", target: { kind: "md", entry: 2, step: 4 } },
      { id: "a", quote: "y", target: { kind: "md", entry: 0, step: 0 } },
      {
        id: "b",
        quote: "y",
        prefix: 7,
        suffix: null,
        offset: Infinity,
        createdAt: "now",
        target: { kind: "html", code: "3:z" },
      },
    ]);
    expect(list).toEqual([
      {
        id: "a",
        target: { kind: "md", entry: 2, step: 4 },
        quote: "x",
        prefix: "",
        suffix: "",
        offset: 0,
        createdAt: 0,
      },
      {
        id: "b",
        target: { kind: "html", code: "3:z" },
        quote: "y",
        prefix: "",
        suffix: "",
        offset: 0,
        createdAt: 0,
      },
    ]);
  });

  it("caps the list and trims the context to the anchor window", () => {
    const many = Array.from({ length: MAX_HIGHLIGHTS + 5 }, (_, i) =>
      highlight({ id: `h${i}`, prefix: "p".repeat(80), suffix: "s".repeat(80), offset: 3.7 }),
    );
    const list = normalizeAgentHighlights(many);
    expect(list).toHaveLength(MAX_HIGHLIGHTS);
    expect(list[list.length - 1]?.id).toBe(`h${MAX_HIGHLIGHTS + 4}`);
    expect(list[0]?.prefix).toHaveLength(40);
    expect(list[0]?.suffix).toHaveLength(40);
    expect(list[0]?.offset).toBe(3);
  });
});

describe("parseAgentHighlightFile", () => {
  it("reads a stored file and falls back to empty on anything else", () => {
    expect(parseAgentHighlightFile(null)).toEqual({ version: 1, highlights: [] });
    expect(parseAgentHighlightFile("{")).toEqual({ version: 1, highlights: [] });
    expect(parseAgentHighlightFile("[]")).toEqual({ version: 1, highlights: [] });
    expect(parseAgentHighlightFile("null")).toEqual({ version: 1, highlights: [] });
    expect(parseAgentHighlightFile("5")).toEqual({ version: 1, highlights: [] });
    expect(parseAgentHighlightFile(JSON.stringify({ highlights: [highlight()] }))).toEqual({
      version: 1,
      highlights: [highlight()],
    });
  });
});

describe("highlightFilePath", () => {
  it("swaps the transcript record's extension and refuses a missing record", () => {
    expect(highlightFilePath(null)).toBeNull();
    expect(highlightFilePath("/home/p/sessions/s1.jsonl")).toBe(
      "/home/p/sessions/s1.annotations.json",
    );
    expect(highlightFilePath("/home/p/sessions/s1")).toBe("/home/p/sessions/s1.annotations.json");
  });
});

describe("codeFingerprint", () => {
  it("changes with the source and stays stable for the same source", () => {
    expect(codeFingerprint("<p>hi</p>")).toBe(codeFingerprint("<p>hi</p>"));
    expect(codeFingerprint("<p>hi</p>")).not.toBe(codeFingerprint("<p>hi!</p>"));
    expect(codeFingerprint("")).toContain("0:");
  });
});

describe("htmlHighlights", () => {
  it("rescopes the anchors a preview frame reported to its document", () => {
    const list = htmlHighlights("9:abc", [
      { id: "a", quote: "x", prefix: "", suffix: "", offset: 1, createdAt: 5 },
      { id: "a", quote: "dup", prefix: "", suffix: "", offset: 2, createdAt: 5 },
      { id: "b", quote: "  ", prefix: "", suffix: "", offset: 0, createdAt: 5 },
      null,
      { quote: "no id", offset: 0 },
    ]);
    expect(list).toEqual([
      {
        id: "a",
        target: { kind: "html", code: "9:abc" },
        quote: "x",
        prefix: "",
        suffix: "",
        offset: 1,
        createdAt: 5,
      },
    ]);
    expect(htmlHighlights("9:abc", "nope")).toEqual([]);
    expect(htmlHighlights("9:abc", [{ id: "c", quote: 5 }])).toEqual([]);
    expect(htmlHighlights("9:abc", [{ id: "c", quote: "y" }])).toEqual([
      {
        id: "c",
        target: { kind: "html", code: "9:abc" },
        quote: "y",
        prefix: "",
        suffix: "",
        offset: 0,
        createdAt: 0,
      },
    ]);
  });
});

describe("mergeHighlights", () => {
  it("unions stored and local lists, the local one winning per id", () => {
    const stored = [highlight({ id: "a", quote: "旧" }), highlight({ id: "b" })];
    const local = [highlight({ id: "a", quote: "新" }), highlight({ id: "c" })];
    const merged = mergeHighlights(stored, local);
    expect(merged.map((h) => h.id)).toEqual(["a", "b", "c"]);
    expect(merged[0]?.quote).toBe("新");
  });
});

describe("newHighlightId", () => {
  it("hands out unique ids", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newHighlightId()));
    expect(ids.size).toBe(50);
  });
});
