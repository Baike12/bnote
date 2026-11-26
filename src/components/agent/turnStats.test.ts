import { describe, expect, it } from "vitest";
import { workIcon, workStats, workStatsLabel } from "./turnStats";

/**
 * The work header's numbers: ZCode's split between "looked at" (per call),
 * "ran" (per call) and "changed" (per distinct file).
 */

describe("workStats", () => {
  it("counts reads per call, not per file", () => {
    const stats = workStats([
      { name: "Read", input: { file_path: "a.ts" } },
      { name: "Read", input: { file_path: "a.ts" } },
      { name: "Grep", input: { pattern: "x" } },
    ]);
    expect(stats).toEqual({ explore: 3, run: 0, change: 0 });
  });

  it("counts an edit to the same file once", () => {
    const stats = workStats([
      { name: "Edit", input: { file_path: "a.ts" } },
      { name: "Write", input: { file_path: "a.ts" } },
      { name: "Edit", input: { file_path: "b.ts" } },
    ]);
    expect(stats.change).toBe(2);
  });

  it("resolves legacy names and ignores unrelated tools", () => {
    const stats = workStats([
      { name: "read_file", input: { file_path: "a" } },
      { name: "bash", input: { command: "ls" } },
      { name: "TodoWrite", input: { todos: [] } },
      { name: "Edit", input: {} },
    ]);
    expect(stats).toEqual({ explore: 1, run: 1, change: 0 });
  });

  it("picks the most consequential icon", () => {
    expect(workIcon({ explore: 3, run: 0, change: 0 })).toBe("search");
    expect(workIcon({ explore: 3, run: 1, change: 0 })).toBe("terminal");
    expect(workIcon({ explore: 3, run: 1, change: 1 })).toBe("edit");
    expect(workIcon({ explore: 0, run: 0, change: 0 })).toBe("brain");
  });

  it("flips the tense when the turn settles", () => {
    const stats = { explore: 2, run: 2, change: 2 };
    expect(workStatsLabel(stats, true)).toBe("已查阅 2 项，已执行 2 命令，已修改 2 文件");
    expect(workStatsLabel(stats, false)).toBe("查阅 2 项，执行 2 命令，修改 2 文件");
  });

  it("drops zero categories and falls back to 思考", () => {
    expect(workStatsLabel({ explore: 0, run: 1, change: 0 }, true)).toBe("已执行 1 命令");
    expect(workStatsLabel({ explore: 0, run: 0, change: 0 }, true)).toBe("思考");
  });
});
