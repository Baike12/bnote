import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentChatItem } from "@/lib/tauri";
import {
  historyFromTranscript,
  parseTranscript,
  summaryMessage,
  SUMMARY_PREAMBLE,
  type TranscriptLine,
} from "./transcript";

/** A record as the writer produces it: one JSON object per line. */
function raw(lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

const replacement: AgentChatItem[] = [
  { type: "message", role: "user", content: [{ type: "text", text: "the summary" }] },
  { type: "message", role: "assistant", content: [{ type: "text", text: "kept round" }] },
];

function compact(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "compact",
    at: 3,
    auto: true,
    before: 4,
    after: 2,
    summary: "the summary",
    ...extra,
  };
}

describe("restore: the newest compaction is the base", () => {
  it("replays only the record lines after the compact line's history", () => {
    const history = historyFromTranscript(
      parseTranscript(
        raw([
          { type: "user", at: 1, text: "the pre-compaction question" },
          { type: "assistant", at: 2, text: "the pre-compaction answer" },
          compact({ history: replacement }),
          { type: "user", at: 4, text: "after" },
        ]),
      ),
    );
    // The replacement comes first, byte for byte, then what the user typed
    // after the boundary.
    expect(history).toEqual([
      ...replacement,
      { type: "message", role: "user", content: [{ type: "text", text: "after" }] },
    ]);
    // The transcript the summary replaced is not fed back to the model.
    expect(JSON.stringify(history)).not.toContain("pre-compaction");
  });

  it("takes the newest compact line when the record holds several", () => {
    const newer: AgentChatItem[] = [
      { type: "message", role: "user", content: [{ type: "text", text: "second summary" }] },
    ];
    const history = historyFromTranscript(
      parseTranscript(
        raw([
          { type: "user", at: 1, text: "first question" },
          compact({ at: 2, history: replacement }),
          { type: "user", at: 3, text: "middle" },
          compact({ at: 4, history: newer }),
          { type: "user", at: 5, text: "latest" },
        ]),
      ),
    );
    expect(history).toEqual([
      ...newer,
      { type: "message", role: "user", content: [{ type: "text", text: "latest" }] },
    ]);
    expect(JSON.stringify(history)).not.toContain("middle");
  });

  it("rebuilds the summary message from the text of an old record", () => {
    const lines = parseTranscript(
      raw([
        { type: "user", at: 1, text: "question before" },
        { type: "assistant", at: 2, text: "answer before" },
        compact(),
        { type: "user", at: 4, text: "after" },
      ]),
    );
    const history = historyFromTranscript(lines);
    expect(history[0]).toEqual(summaryMessage("the summary"));
    expect(history).toHaveLength(2);
    expect(JSON.stringify(history[1])).toContain("after");
    expect(JSON.stringify(history)).not.toContain("question before");
  });

  it("replays the whole record when no compact line exists", () => {
    const history = historyFromTranscript(
      parseTranscript(
        raw([
          { type: "user", at: 1, text: "one" },
          { type: "assistant", at: 2, text: "two" },
          { type: "user", at: 3, text: "three" },
        ]),
      ),
    );
    expect(history).toHaveLength(3);
  });

  it("ignores a malformed history field instead of failing the record", () => {
    // Unknown roles, non-objects and a missing content array are dropped; an
    // empty result falls back to the summary text.
    const history = historyFromTranscript(
      parseTranscript(
        raw([
          compact({
            history: [
              { type: "message", role: "system", content: [] },
              42,
              { type: "message", role: "user" },
              { type: "notice", role: "user", content: [] },
            ],
          }),
          { type: "user", at: 4, text: "after" },
        ]),
      ),
    );
    expect(history[0]).toEqual(summaryMessage("the summary"));
    expect(history).toHaveLength(2);
  });

  it("parses a valid history array into the model items", () => {
    const lines: TranscriptLine[] = parseTranscript(raw([compact({ history: replacement })]));
    const line = lines[0];
    expect(line?.type).toBe("compact");
    if (line?.type !== "compact") throw new Error("not compact");
    expect(line.history).toEqual(replacement);
  });

  it("the synthesized summary matches the backend's round-boundary preamble", () => {
    // The backend refuses to treat the synthetic message as a user round by
    // this exact prefix (is_user_prompt / is_summary_message). A restore that
    // invented a different wording would make the summary look like a prompt
    // and be summarized away on the next compaction.
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const rust = readFileSync(resolve(root, "src-tauri/src/agent/compact.rs"), "utf8");
    expect(rust).toContain(SUMMARY_PREAMBLE);
    const synthesized = summaryMessage("body");
    expect(JSON.stringify(synthesized)).toContain(SUMMARY_PREAMBLE);
    expect(JSON.stringify(synthesized)).toContain("The conversation is summarized below");
  });
});
