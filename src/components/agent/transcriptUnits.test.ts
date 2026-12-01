import { describe, expect, it } from "vitest";
import type { ChatEntry } from "./model";
import { buildTranscriptUnits, unitIndexForEntry } from "./transcriptUnits";

function entry(role: ChatEntry["role"], text = role): ChatEntry {
  return { role, text, at: 0, items: null };
}

describe("buildTranscriptUnits", () => {
  it("groups a user message with the assistant entries that answer it", () => {
    const units = buildTranscriptUnits([entry("user"), entry("assistant"), entry("assistant")]);
    expect(units).toEqual([{ start: 0, end: 3 }]);
  });

  it("starts a new unit at each user message", () => {
    const units = buildTranscriptUnits([
      entry("user"),
      entry("assistant"),
      entry("user"),
      entry("assistant"),
    ]);
    expect(units).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it("a notice is its own unit and keeps the following assistant with it", () => {
    const units = buildTranscriptUnits([
      entry("user"),
      entry("assistant"),
      entry("notice"),
      entry("assistant"),
    ]);
    expect(units).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it("keeps a stray assistant entry at the head as a unit of its own", () => {
    const units = buildTranscriptUnits([entry("assistant"), entry("user"), entry("assistant")]);
    expect(units).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 3 },
    ]);
  });

  it("is empty for an empty transcript", () => {
    expect(buildTranscriptUnits([])).toEqual([]);
  });
});

describe("unitIndexForEntry", () => {
  const units = buildTranscriptUnits([
    entry("user"),
    entry("assistant"),
    entry("user"),
    entry("assistant"),
  ]);

  it("maps an absolute entry index to its unit", () => {
    expect(unitIndexForEntry(units, 0)).toBe(0);
    expect(unitIndexForEntry(units, 1)).toBe(0);
    expect(unitIndexForEntry(units, 2)).toBe(1);
    expect(unitIndexForEntry(units, 3)).toBe(1);
  });

  it("returns -1 outside the entry list", () => {
    expect(unitIndexForEntry(units, -1)).toBe(-1);
    expect(unitIndexForEntry(units, 4)).toBe(-1);
  });
});
