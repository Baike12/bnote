import { beforeEach, describe, expect, it } from "vitest";

import { clearPreviewHeights, knownPreviewHeight, rememberPreviewHeight } from "./htmlPreviewCache";

/**
 * The transcript's virtualizer unmounts a turn that leaves the window and
 * rebuilds it when the reader scrolls back. A preview paints at the height its
 * geometry already holds only if the last measurement survives that unmount;
 * these tests keep the cache's contract (per source, most recent, bounded).
 */
describe("preview heights across remounts", () => {
  beforeEach(() => clearPreviewHeights());

  it("has no height for a source that was never on screen", () => {
    expect(knownPreviewHeight("<p>new</p>")).toBeNull();
  });

  it("remembers the last measured height per source", () => {
    rememberPreviewHeight("<p>a</p>", 612);
    rememberPreviewHeight("<p>b</p>", 200);
    expect(knownPreviewHeight("<p>a</p>")).toBe(612);
    expect(knownPreviewHeight("<p>b</p>")).toBe(200);
    // A later measurement of the same source replaces the old one.
    rememberPreviewHeight("<p>a</p>", 700);
    expect(knownPreviewHeight("<p>a</p>")).toBe(700);
  });

  it("evicts the least recently used source once the cache is full", () => {
    for (let i = 0; i < 60; i += 1) rememberPreviewHeight(`<p>${i}</p>`, i + 1);
    // Reading refreshes a source's position; the untouched oldest is evicted.
    expect(knownPreviewHeight("<p>0</p>")).toBe(1);
    rememberPreviewHeight("<p>60</p>", 61);
    expect(knownPreviewHeight("<p>0</p>")).toBe(1);
    expect(knownPreviewHeight("<p>1</p>")).toBeNull();
  });
});
