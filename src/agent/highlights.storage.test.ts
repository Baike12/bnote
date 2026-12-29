import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => {
  const files = new Map<string, string>();
  const writes: string[] = [];
  const api = {
    readFile: async (path: string): Promise<string> => {
      const raw = files.get(path);
      if (raw === undefined) throw new Error(`READ_FAILED: ${path}`);
      return raw;
    },
    writeFile: async (path: string, text: string): Promise<void> => {
      files.set(path, text);
      writes.push(path);
    },
  };
  return { files, writes, api };
});

vi.mock("@/lib/tauri", () => ({ api: disk.api }));

import {
  flushAgentHighlights,
  loadAgentHighlights,
  saveAgentHighlights,
  type AgentHighlight,
} from "./highlights";

/**
 * Agent highlight persistence: one sidecar file per session, beside its
 * transcript record (`<session>.annotations.json`). The store is a module
 * singleton, so every test uses its own path.
 */

function highlight(id: string, quote = "q"): AgentHighlight {
  return {
    id,
    target: { kind: "md", entry: 0, step: 0 },
    quote,
    prefix: "",
    suffix: "",
    offset: 0,
    createdAt: 1,
  };
}

beforeEach(() => {
  disk.files.clear();
  disk.writes.length = 0;
});

describe("agent highlight store", () => {
  it("reads a session's sidecar file", async () => {
    const path = "/home/p/sessions/read.jsonl.annotations.json";
    disk.files.set(path, JSON.stringify({ version: 1, highlights: [highlight("a")] }));
    await expect(loadAgentHighlights(path)).resolves.toEqual([highlight("a")]);
  });

  it("a missing or malformed file reads as no highlights", async () => {
    await expect(
      loadAgentHighlights("/home/p/sessions/missing.jsonl.annotations.json"),
    ).resolves.toEqual([]);
    const broken = "/home/p/sessions/broken.jsonl.annotations.json";
    disk.files.set(broken, "{oops");
    await expect(loadAgentHighlights(broken)).resolves.toEqual([]);
  });

  it("writes the list into the session's own file after the debounce", async () => {
    const path = "/home/p/sessions/save.jsonl.annotations.json";
    saveAgentHighlights(path, [highlight("a"), highlight("b", "第二个")]);
    await vi.waitFor(() => expect(disk.writes).toEqual([path]));
    const written: unknown = JSON.parse(disk.files.get(path) ?? "{}");
    expect(written).toEqual({
      version: 1,
      highlights: [highlight("a"), highlight("b", "第二个")],
    });
  });

  it("a flush lands a pending change without waiting for the debounce", async () => {
    const path = "/home/p/sessions/flush.jsonl.annotations.json";
    saveAgentHighlights(path, [highlight("a")]);
    await vi.waitFor(() => {
      flushAgentHighlights();
      expect(disk.writes).toEqual([path]);
    });
  });
});
