import { describe, expect, it } from "vitest";
import {
  appendText,
  appendThinking,
  newTurn,
  pushToolStep,
  type ChatEntry,
  type Turn,
} from "./model";
import { turnBlockCount } from "./turnBlocks";
import {
  UNIT_MAX_BLOCKS,
  buildTranscriptUnits,
  entryBlockCount,
  unitIndexForEntry,
  unitKey,
  type TranscriptUnit,
} from "./transcriptUnits";

function entry(role: ChatEntry["role"], text = role): ChatEntry {
  return { role, text, at: 0, items: null };
}

/** A turn with exactly `count` rendered blocks: alternating text stretches and one-tool work runs. */
function turnWithBlocks(count: number): Turn {
  const turn = newTurn(0);
  for (let i = 0; i < count; i += 1) {
    if (i % 2 === 0) appendText(turn, `p${i}`);
    else pushToolStep(turn, `t${i}`, 0);
  }
  return turn;
}

function assistantWithBlocks(count: number): ChatEntry {
  const turn = turnWithBlocks(count);
  return { role: "assistant", text: turn.text, at: 0, items: null, turn };
}

/** The (entry, block) rows a set of units renders, in document order. */
function renderedRows(units: readonly TranscriptUnit[], entries: readonly ChatEntry[]): string[] {
  const rows: string[] = [];
  for (const unit of units) {
    for (let e = unit.start; e < unit.end; e += 1) {
      const blocks = entryBlockCount(entries[e]!);
      const last = e === unit.end - 1;
      const from = last ? (unit.blockStart ?? 0) : 0;
      const to = last && unit.blockEnd !== undefined ? Math.min(unit.blockEnd, blocks) : blocks;
      for (let b = from; b < to; b += 1) rows.push(`${e}:${b}`);
    }
  }
  return rows;
}

function expectedRows(entries: readonly ChatEntry[]): string[] {
  return entries.flatMap((item, e) =>
    Array.from({ length: entryBlockCount(item) }, (_, b) => `${e}:${b}`),
  );
}

function maxRowsPerUnit(units: readonly TranscriptUnit[], entries: readonly ChatEntry[]): number {
  return Math.max(0, ...units.map((unit) => renderedRows([unit], entries).length));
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

  it("slices a long assistant turn across units at the block budget", () => {
    // The 2026-12-27 incident: a turn with dozens of rounds mounted as one
    // unit put thousands of nodes into the WebView. The turn is split into
    // bounded slices that still start in the unit holding its question.
    const entries = [entry("user"), assistantWithBlocks(20)];
    const units = buildTranscriptUnits(entries, 8);
    // The user row takes one of the 8 budget slots; the turn fills the rest.
    expect(units).toEqual([
      { start: 0, end: 2, blockEnd: 7 },
      { start: 1, end: 2, blockStart: 7, blockEnd: 15 },
      { start: 1, end: 2, blockStart: 15 },
    ]);
    expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
    expect(maxRowsPerUnit(units, entries)).toBeLessThanOrEqual(8);
    expect(new Set(units.map(unitKey)).size).toBe(units.length);
  });

  it("slices a turn that opens a unit with the full budget", () => {
    const entries = [assistantWithBlocks(20)];
    const units = buildTranscriptUnits(entries, 8);
    expect(units).toEqual([
      { start: 0, end: 1, blockEnd: 8 },
      { start: 0, end: 1, blockStart: 8, blockEnd: 16 },
      { start: 0, end: 1, blockStart: 16 },
    ]);
    expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
  });

  it("never crosses a semantic boundary to fill the budget", () => {
    const entries = [
      entry("user"),
      assistantWithBlocks(20),
      entry("user"),
      assistantWithBlocks(20),
    ];
    const units = buildTranscriptUnits(entries, 8);
    expect(units.map((unit) => [unit.start, unit.end, unit.blockStart, unit.blockEnd])).toEqual([
      [0, 2, undefined, 7],
      [1, 2, 7, 15],
      [1, 2, 15, undefined],
      [2, 4, undefined, 7],
      [3, 4, 7, 15],
      [3, 4, 15, undefined],
    ]);
    expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
  });

  it("keeps a notice with the turn slice that answers it", () => {
    const entries = [entry("notice"), assistantWithBlocks(2)];
    expect(buildTranscriptUnits(entries, 8)).toEqual([{ start: 0, end: 2 }]);
    const big = [entry("notice"), assistantWithBlocks(20)];
    const units = buildTranscriptUnits(big, 8);
    expect(units[0]).toEqual({ start: 0, end: 2, blockEnd: 7 });
    expect(renderedRows(units, big)).toEqual(expectedRows(big));
  });

  it("counts an empty turn or a turn-less assistant as one row and never stalls", () => {
    const emptyTurn: ChatEntry = {
      role: "assistant",
      text: "",
      at: 0,
      items: null,
      turn: newTurn(0),
    };
    const entries = [entry("user"), emptyTurn, entry("notice")];
    const units = buildTranscriptUnits(entries, 8);
    expect(units).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 3 },
    ]);
    expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
  });

  it("treats a non-positive budget as one block per unit", () => {
    const entries = [entry("user"), assistantWithBlocks(4)];
    for (const budget of [0, -3]) {
      const units = buildTranscriptUnits(entries, budget);
      expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
      expect(maxRowsPerUnit(units, entries)).toBeLessThanOrEqual(1);
    }
  });

  it("keeps one continuous work run as one block so its whole fold stays in one unit", () => {
    // A long restored work run is a single fold (one block): the unit budget
    // bounds the mounts between prose stretches and whole work runs, while
    // the fold's lazy body keeps a collapsed long run out of the DOM.
    const turn = newTurn(0);
    for (let i = 0; i < 95; i += 1) {
      if (i % 2 === 0) appendThinking(turn, "想", i);
      else pushToolStep(turn, `t${i}`, 0);
    }
    const entries: ChatEntry[] = [
      entry("user"),
      { role: "assistant", text: turn.text, at: 0, items: null, turn },
    ];
    expect(turnBlockCount(turn)).toBe(1);
    const units = buildTranscriptUnits(entries);
    expect(units).toEqual([{ start: 0, end: 2 }]);
    expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
  });

  it("keeps the default budget small enough to bound a mounted window", () => {
    // The budget is the only knob between the transcript and an unbounded
    // subtree; raising it back to "a whole turn" reopens the 2026-12-27 freeze.
    expect(UNIT_MAX_BLOCKS).toBeGreaterThan(0);
    expect(UNIT_MAX_BLOCKS).toBeLessThanOrEqual(16);
    const entries = [entry("user"), assistantWithBlocks(500)];
    const units = buildTranscriptUnits(entries);
    expect(maxRowsPerUnit(units, entries)).toBeLessThanOrEqual(UNIT_MAX_BLOCKS);
    expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
  });
});

describe("the units partition a streaming turn stably", () => {
  function entriesAt(blocks: number): ChatEntry[] {
    return [entry("user"), assistantWithBlocks(blocks)];
  }

  it("covers every block exactly once for every prefix length", () => {
    for (let blocks = 1; blocks <= 40; blocks += 1) {
      const entries = entriesAt(blocks);
      const units = buildTranscriptUnits(entries);
      expect(turnBlockCount(entries[1]!.turn!)).toBe(blocks);
      expect(renderedRows(units, entries)).toEqual(expectedRows(entries));
      expect(maxRowsPerUnit(units, entries)).toBeLessThanOrEqual(UNIT_MAX_BLOCKS);
      expect(new Set(units.map(unitKey)).size).toBe(units.length);
    }
  });

  it("only grows the tail and appends units as the turn streams, never re-keys earlier ones", () => {
    const full = buildTranscriptUnits(entriesAt(40)).map(unitKey);
    for (let blocks = 1; blocks <= 40; blocks += 1) {
      const keys = buildTranscriptUnits(entriesAt(blocks)).map(unitKey);
      expect(full.slice(0, keys.length)).toEqual(keys);
    }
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
