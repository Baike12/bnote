import { describe, expect, it } from "vitest";
import { appendText, appendThinking, lastText, newTurn, pushToolStep, turnBlocks } from "./model";

/** One work process per turn: only the last text row stays outside the fold. */
describe("turn blocks", () => {
  it("folds narration prose between tool calls into one work process and leaves the final text outside", () => {
    // 2026-12-25: the model narrated between tool calls ("现在修改 Rust 端。").
    // Each narration used to split the work fold into several sections; the
    // finished turn should show one work summary plus the final answer.
    const turn = newTurn(0);
    appendThinking(turn, "先看状态", 1_000);
    pushToolStep(turn, "t1", 1_100);
    turn.tools.push({ id: "t1", name: "Read", input: {}, ok: true });
    appendText(turn, "现在修改 Rust 端。");
    pushToolStep(turn, "t2", 1_200);
    turn.tools.push({ id: "t2", name: "Edit", input: {}, ok: true });
    appendText(turn, "接下来改前端。");
    pushToolStep(turn, "t3", 1_300);
    turn.tools.push({ id: "t3", name: "Edit", input: {}, ok: true });
    appendText(turn, "已完成。");
    const blocks = turnBlocks(turn);
    expect(blocks.map((block) => block.kind)).toEqual(["work", "text"]);
    const work = blocks[0];
    expect(work?.kind === "work" && work.steps.map((step) => step.kind)).toEqual([
      "thinking",
      "tool",
      "text",
      "tool",
      "text",
      "tool",
    ]);
    expect(blocks[1]?.kind === "text" && turn.text.slice(blocks[1].start, blocks[1].end)).toBe(
      "已完成。",
    );
    expect(lastText(turn)).toBe("已完成。");
  });

  it("keeps the last text visible when a tool call follows it", () => {
    // The answer was written, then a housekeeping tool ran with no further
    // prose: the last text is still the answer and must not be swallowed by
    // the trailing work.
    const turn = newTurn(0);
    appendThinking(turn, "停止下载后给方案", 1_000);
    appendText(turn, "已停止下载。下面只给方案。");
    pushToolStep(turn, "t1", 1_100);
    turn.tools.push({ id: "t1", name: "TodoWrite", input: {}, ok: true });
    const blocks = turnBlocks(turn);
    expect(blocks.map((block) => block.kind)).toEqual(["work", "text", "work"]);
    expect(blocks[1]?.kind === "text" && turn.text.slice(blocks[1].start, blocks[1].end)).toBe(
      "已停止下载。下面只给方案。",
    );
  });
});
