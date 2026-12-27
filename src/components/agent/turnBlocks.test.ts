import { describe, expect, it } from "vitest";
import {
  appendText,
  appendThinking,
  closeThinking,
  lastText,
  newTurn,
  pushToolStep,
} from "./model";
import { WORK_BLOCK_MAX_STEPS, turnBlockCount, turnBlocks } from "./turnBlocks";

/** Visibility by kind: every text row is a message, only thinking/tools fold. */
describe("turn blocks", () => {
  it("keeps every prose row visible and folds only the work runs between them", () => {
    // The model narrated between tool calls ("现在修改 Rust 端。"). Position
    // never decides visibility: each prose stretch is its own message and the
    // work between them folds into runs.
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
    expect(blocks.map((block) => block.kind)).toEqual([
      "work",
      "text",
      "work",
      "text",
      "work",
      "text",
    ]);
    const work = blocks[0];
    expect(work?.kind === "work" && work.steps.map((step) => step.kind)).toEqual([
      "thinking",
      "tool",
    ]);
    const texts = blocks
      .filter((block): block is Extract<typeof block, { kind: "text" }> => block.kind === "text")
      .map((block) => turn.text.slice(block.start, block.end));
    expect(texts).toEqual(["现在修改 Rust 端。", "接下来改前端。", "已完成。"]);
    expect(lastText(turn)).toBe("已完成。");
  });

  it("keeps the report visible when a housekeeping tool and a short note follow it", () => {
    // The 2026-12-26 invest regression: the report was written, TodoWrite ran
    // (the todo gate), then a short closing note arrived. Inferring the answer
    // as the last text folded the report into the work section and showed
    // only the note. By kind, the report stays a visible message.
    const turn = newTurn(0);
    appendThinking(turn, "汇总四位专家的报告", 1_000);
    appendText(turn, "英伟达综合分析报告：……（正文）");
    pushToolStep(turn, "t1", 1_100);
    turn.tools.push({ id: "t1", name: "TodoWrite", input: {}, ok: true });
    appendText(turn, "报告已完成。");
    const blocks = turnBlocks(turn);
    expect(blocks.map((block) => block.kind)).toEqual(["work", "text", "work", "text"]);
    const texts = blocks
      .filter((block): block is Extract<typeof block, { kind: "text" }> => block.kind === "text")
      .map((block) => turn.text.slice(block.start, block.end));
    expect(texts).toEqual(["英伟达综合分析报告：……（正文）", "报告已完成。"]);
    for (const block of blocks) {
      if (block.kind !== "work") continue;
      const workText = block.steps
        .filter((step) => step.kind === "text")
        .map((step) => turn.text.slice(step.start, step.end));
      expect(workText).toEqual([]);
    }
  });

  it("keeps the last text visible when a tool call follows it", () => {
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

  it("a pure text turn has no work block at all", () => {
    const turn = newTurn(0);
    appendText(turn, "只回答");
    expect(turnBlocks(turn).map((block) => block.kind)).toEqual(["text"]);
  });

  it("folds a long work run into chunks of at most WORK_BLOCK_MAX_STEPS steps", () => {
    const turn = newTurn(0);
    const expected: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      if (i % 2 === 0) {
        appendThinking(turn, `想${i}`, 1_000 + i);
        expected.push("thinking");
      } else {
        pushToolStep(turn, `t${i}`, 1_000 + i);
        expected.push(`tool:t${i}`);
      }
    }
    expect(WORK_BLOCK_MAX_STEPS).toBeGreaterThan(0);
    expect(WORK_BLOCK_MAX_STEPS).toBeLessThanOrEqual(12);
    const blocks = turnBlocks(turn);
    expect(blocks.map((block) => block.kind)).toEqual(["work", "work", "work"]);
    expect(blocks.map((block) => (block.kind === "work" ? block.steps.length : -1))).toEqual([
      WORK_BLOCK_MAX_STEPS,
      WORK_BLOCK_MAX_STEPS,
      20 - WORK_BLOCK_MAX_STEPS * 2,
    ]);
    // Each chunk keeps its absolute first step index (disclosure keys) and
    // together they preserve the run's steps in order.
    expect(blocks.map((block) => (block.kind === "work" ? block.start : -1))).toEqual([0, 8, 16]);
    const seen = blocks.flatMap((block) =>
      block.kind === "work"
        ? block.steps.map((step) => (step.kind === "tool" ? `tool:${step.id}` : step.kind))
        : [],
    );
    expect(seen).toEqual(expected);
    expect(turnBlockCount(turn)).toBe(blocks.length);
  });

  it("turnBlockCount always equals the block list (the virtualizer's budget depends on it)", () => {
    // The unit budget counts blocks without materializing them; if the two
    // ever disagree a unit slices past its budget or drops a block.
    let state = 0x2f6e2b1;
    const next = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % n;
    };
    for (let run = 0; run < 120; run += 1) {
      const turn = newTurn(0);
      const steps = 1 + next(30);
      for (let s = 0; s < steps; s += 1) {
        const action = next(4);
        if (action === 0) appendThinking(turn, "想", 1_000 + s);
        else if (action === 1) closeThinking(turn, 1_000 + s);
        else if (action === 2) appendText(turn, "文");
        else pushToolStep(turn, `t${s}`, 1_000 + s);
      }
      expect(turnBlockCount(turn)).toBe(turnBlocks(turn).length);
    }
  });
});
