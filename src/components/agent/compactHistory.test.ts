import { describe, expect, it } from "vitest";
import type { AgentChatItem } from "@/lib/tauri";
import { cloneEntry, entriesFromLines, entriesToLines, type ChatEntry } from "./model";
import { compactLine, type TranscriptLine } from "@/study/transcript";

const history: AgentChatItem[] = [
  {
    type: "message",
    role: "user",
    content: [{ type: "text", text: "summary of the older rounds" }],
  },
  {
    type: "message",
    role: "assistant",
    content: [
      { type: "thinking", text: "why", signature: "sig", redacted: "opaque" },
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: "rendered",
        is_error: false,
        images: [{ mediaType: "image/png", data: "AA" }],
      },
    ],
  },
];

function compactEntry(at = 5): ChatEntry {
  return {
    role: "compact",
    text: "summary of the older rounds",
    at,
    items: null,
    compact: { auto: true, before: 40, after: 2, history },
  };
}

describe("compact history survives the UI round trip (the fork prefix needs it)", () => {
  it("entriesFromLines carries the parsed history onto the compact entry", () => {
    const line = compactLine({ at: 5, auto: true, before: 40, after: 2, summary: "s", history });
    const [entry] = entriesFromLines([line]);
    expect(entry?.compact?.history).toEqual(history);
  });

  it("entriesToLines writes the history back into the record line", () => {
    const lines = entriesToLines([compactEntry()]);
    const line = lines[0];
    expect(line?.type).toBe("compact");
    if (line?.type !== "compact") throw new Error("not compact");
    expect(line.history).toEqual(history);
    // The counts and the summary still ride on the same line.
    expect(line).toMatchObject({
      auto: true,
      before: 40,
      after: 2,
      summary: "summary of the older rounds",
    });
  });

  it("cloneEntry deep-copies the history so a fork prefix cannot alias its source", () => {
    const source = compactEntry();
    const copy = cloneEntry(source);
    expect(copy.compact?.history).toEqual(history);
    expect(copy.compact?.history).not.toBe(history);
    const sourceBlock = source.compact?.history?.[1]?.content[1];
    const copyBlock = copy.compact?.history?.[1]?.content[1];
    expect(copyBlock).not.toBe(sourceBlock);
    if (copyBlock?.type === "tool_result" && sourceBlock?.type === "tool_result") {
      expect(copyBlock.images).not.toBe(sourceBlock.images);
      expect(copyBlock.images?.[0]).not.toBe(sourceBlock.images?.[0]);
    }
  });

  it("an old compact line without history leaves the field absent", () => {
    const line: TranscriptLine = {
      type: "compact",
      at: 1,
      auto: false,
      before: 2,
      after: 1,
      summary: "s",
    };
    const [entry] = entriesFromLines([line]);
    expect(entry?.compact?.history).toBeUndefined();
    const roundTrip = entriesToLines([entry as ChatEntry]);
    const back = roundTrip[0];
    if (back?.type !== "compact") throw new Error("not compact");
    expect(back.history).toBeUndefined();
  });
});
