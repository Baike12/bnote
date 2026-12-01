import { describe, expect, it } from "vitest";
import { buildSwitcherResults, switcherRepeatDir } from "./switcher";

/**
 * Quick-switcher ranking is the "jump to a note" contract. Three properties
 * matter to the user and are not visible from the data alone:
 *
 *   - a note whose own name matches outranks the contents of a matching folder;
 *   - a typed folder name turns into "the files of that folder, by recency";
 *   - the empty query is the recency jump list, with the open note removed.
 *
 * Every case runs the real ranking function over a flat index, no UI.
 */

const VAULT = "/v";

const FILES = [
  "bnote/bnote-notes.md",
  "bnote/ideas.md",
  "projects/kanban.md",
  "projects/reading/books.md",
  "inbox.md",
  "archive/old.md",
];

const RECENT = ["/v/inbox.md", "/v/projects/kanban.md"];

const items = (query: string, extra: { excludeAbs?: string | null; limit?: number } = {}) =>
  buildSwitcherResults(
    FILES,
    RECENT,
    VAULT,
    query,
    extra.excludeAbs ?? null,
    extra.limit ?? 50,
  ).map((r) => r.item);

describe("empty query: the recency jump list", () => {
  it("orders the recently opened files first and the never opened ones after them", () => {
    expect(items("")).toEqual([
      "inbox.md",
      "projects/kanban.md",
      "bnote/bnote-notes.md",
      "bnote/ideas.md",
      "projects/reading/books.md",
      "archive/old.md",
    ]);
  });

  it("drops the note that is already open so the list starts at the previous one", () => {
    expect(items("", { excludeAbs: "/v/inbox.md" })[0]).toBe("projects/kanban.md");
    expect(items("", { excludeAbs: "/v/inbox.md" })).not.toContain("inbox.md");
  });

  it("without a vault path there is nothing absolute to exclude, so the list stays complete", () => {
    const all = buildSwitcherResults(FILES, [], null, "", "/v/inbox.md").map((r) => r.item);
    expect(all).toContain("inbox.md");
    // With no recency the input order is preserved.
    expect(all).toEqual(FILES);
  });
});

describe("name matches", () => {
  it("a note named like the query outranks a folder whose contents match too", () => {
    const result = items("bnote");
    expect(result[0]).toBe("bnote/bnote-notes.md");
  });

  it("carries the matched positions for highlighting", () => {
    const [first] = buildSwitcherResults(FILES, RECENT, VAULT, "kanban");
    expect(first?.item).toBe("projects/kanban.md");
    expect(first?.positions.length).toBeGreaterThan(0);
  });
});

describe("folder matches", () => {
  it("typing a folder name contributes its files ordered by open recency", () => {
    const result = items("projects");
    expect(result).toContain("projects/kanban.md");
    expect(result).toContain("projects/reading/books.md");
    // The opened file of that folder comes before the never-opened one.
    expect(result.indexOf("projects/kanban.md")).toBeLessThan(
      result.indexOf("projects/reading/books.md"),
    );
  });

  it("an ancestor folder absorbs its descendants: files are listed once", () => {
    const result = items("projects");
    expect(result.filter((item) => item === "projects/reading/books.md")).toHaveLength(1);
  });
});

describe("queries that cross the folder boundary", () => {
  const NESTED = ["abcd/efg.md", "xabex/efg.md", "notes/hij.md"];
  const nested = (query: string) =>
    buildSwitcherResults(NESTED, [], "/v", query).map((r) => r.item);

  it("a folder prefix plus a name prefix finds the file (`abef` → `abcd/efg.md`)", () => {
    expect(nested("abef")).toContain("abcd/efg.md");
    expect(nested("abef")[0]).toBe("abcd/efg.md");
  });

  it("the folder part does not have to start the folder (`cdef` still lands)", () => {
    expect(nested("cdef")).toContain("abcd/efg.md");
  });

  it("a version where both parts start their words ranks below one where they start the components", () => {
    expect(nested("abef").indexOf("abcd/efg.md")).toBeLessThan(
      nested("abef").indexOf("xabex/efg.md"),
    );
  });
});

describe("full-path matches and the cap", () => {
  it("a multi-term query no single folder satisfies still matches through the whole path", () => {
    expect(items("reading books")).toContain("projects/reading/books.md");
  });

  it("deduplicates across the three sections and caps the total", () => {
    const full = items("o");
    expect(new Set(full).size).toBe(full.length);
    expect(items("o", { limit: 2 })).toHaveLength(2);
  });

  it("a query that matches nothing returns an empty list", () => {
    expect(items("qqqq")).toEqual([]);
  });
});

describe("chord repeats while the switcher is open", () => {
  const event = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {}) => ({
    key,
    metaKey: mods.meta ?? true,
    ctrlKey: mods.ctrl ?? false,
    shiftKey: mods.shift ?? false,
  });

  it("repeats the opening chord forward, Shift+chord back", () => {
    expect(switcherRepeatDir(event("o"), "o")).toBe(1);
    expect(switcherRepeatDir(event("O", { shift: true }), "o")).toBe(-1);
  });

  it("accepts Ctrl as the modifier on non-mac platforms", () => {
    expect(switcherRepeatDir(event("o", { meta: false, ctrl: true }), "o")).toBe(1);
  });

  it("is not a repeat: another key, no modifier, or no recorded chord", () => {
    expect(switcherRepeatDir(event("p"), "o")).toBeNull();
    expect(switcherRepeatDir(event("o", { meta: false }), "o")).toBeNull();
    expect(switcherRepeatDir(event("o"), null)).toBeNull();
  });
});

describe("equal name hits", () => {
  it("keeps the index order when two folders hold the same file name", () => {
    // Same basename, same match score, no recency: the tiebreak comparator
    // runs and must report equality instead of an arbitrary order.
    const FILES = ["a/note.md", "b/note.md"];
    expect(buildSwitcherResults(FILES, [], "/v", "note").map((r) => r.item)).toEqual([
      "a/note.md",
      "b/note.md",
    ]);
  });
});
