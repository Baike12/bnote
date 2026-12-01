import { describe, expect, it } from "vitest";
import {
  createTranscriptViewMemory,
  transcriptViewKey,
  TRANSCRIPT_VIEW_LIMIT,
} from "./transcriptView";

describe("transcript view memory", () => {
  it("returns the saved position per conversation", () => {
    const memory = createTranscriptViewMemory();
    memory.set("a", { start: 2, delta: -40, atEnd: false });
    expect(memory.get("a")).toEqual({ start: 2, delta: -40, atEnd: false });
    expect(memory.get("b")).toBeUndefined();
  });

  it("evicts the least recently used conversation at the limit", () => {
    const memory = createTranscriptViewMemory(2);
    memory.set("a", { start: 0, delta: 0, atEnd: true });
    memory.set("b", { start: 1, delta: 0, atEnd: true });
    // Reading `a` makes `b` the oldest.
    expect(memory.get("a")).toBeDefined();
    memory.set("c", { start: 2, delta: 0, atEnd: true });
    expect(memory.get("b")).toBeUndefined();
    expect(memory.get("a")).toBeDefined();
    expect(memory.get("c")).toBeDefined();
  });

  it("keeps at most the configured number of conversations", () => {
    const memory = createTranscriptViewMemory(3);
    for (let i = 0; i < 10; i += 1) {
      memory.set(`c${i}`, { start: i, delta: 0, atEnd: true });
    }
    expect(memory.get(`c${10 - 4}`)).toBeUndefined();
    expect(memory.get(`c${10 - 3}`)).toBeDefined();
    expect(memory.get(`c${10 - 1}`)).toBeDefined();
  });

  it("overwrites and deletes entries", () => {
    const memory = createTranscriptViewMemory();
    memory.set("a", { start: 0, delta: 0, atEnd: true });
    memory.set("a", { start: 4, delta: -8, atEnd: false });
    expect(memory.get("a")).toEqual({ start: 4, delta: -8, atEnd: false });
    memory.delete("a");
    expect(memory.get("a")).toBeUndefined();
    expect(TRANSCRIPT_VIEW_LIMIT).toBeGreaterThan(0);
  });

  it("clears every conversation's place at once", () => {
    const memory = createTranscriptViewMemory();
    memory.set("a", { start: 0, delta: 0, atEnd: true });
    memory.set("b", { start: 1, delta: 0, atEnd: true });
    memory.clear();
    expect(memory.get("a")).toBeUndefined();
    expect(memory.get("b")).toBeUndefined();
  });
});

describe("the view key", () => {
  it("is the transcript path, so a restored conversation finds its place again", () => {
    // An idle conversation is dropped on a switch and restored under a new
    // `Conv.key`; the path is what survives that round trip.
    const before = { key: "c3", transcriptPath: "/home/p/s42.jsonl", sessionFileId: "s42" };
    const after = { key: "c9", transcriptPath: "/home/p/s42.jsonl", sessionFileId: "s42" };
    expect(transcriptViewKey(before)).toBe(transcriptViewKey(after));
  });

  it("falls back to the record id, then the live key", () => {
    expect(transcriptViewKey({ key: "c1", transcriptPath: null, sessionFileId: "s7" })).toBe("s7");
    expect(transcriptViewKey({ key: "c1", transcriptPath: "", sessionFileId: null })).toBe("c1");
    expect(transcriptViewKey(null)).toBe("welcome");
  });
});
