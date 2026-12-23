import { describe, expect, it } from "vitest";
import { appendText, appendThinking, lastText, newTurn, pushToolStep, turnBlocks } from "./model";

/** Work runs and assistant text rows: visibility is decided by kind, not position. */
describe("turn blocks", () => {
  it("a reply followed by a tool call and a short note keeps every text row a message", () => {
    // 2026-12-23: the plan was written, TodoWrite ran, then a short wrap-up
    // followed. Folding everything before the trailing text swallowed the plan.
    const turn = newTurn(0);
    appendThinking(turn, "停止下载后给方案", 1_000);
    pushToolStep(turn, "t1", 1_100);
    turn.tools.push({ id: "t1", name: "TaskStop", input: { task_id: "b9" }, ok: true });
    appendThinking(turn, "整理方案", 1_200);
    appendText(turn, "已停止下载。方案如下。");
    pushToolStep(turn, "t2", 1_300);
    turn.tools.push({ id: "t2", name: "TodoWrite", input: {}, ok: true });
    appendText(turn, "待办已清理。");
    const blocks = turnBlocks(turn);
    expect(blocks.map((block) => block.kind)).toEqual(["work", "text", "work", "text"]);
    expect(blocks[1]?.kind === "text" && turn.text.slice(blocks[1].start, blocks[1].end)).toBe(
      "已停止下载。方案如下。",
    );
    expect(lastText(turn)).toBe("待办已清理。");
  });
});
