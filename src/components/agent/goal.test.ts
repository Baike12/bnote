import { describe, expect, it } from "vitest";
import type { AgentGoal } from "@/lib/tauri";
import {
  goalCanResume,
  goalStatusLabel,
  goalStatusText,
  goalTokensLabel,
  goalTurnsLabel,
  goalUnfinished,
  parseTokenBudget,
} from "./goal";

function goal(patch: Partial<AgentGoal> = {}): AgentGoal {
  return {
    id: "g1",
    objective: "ship the goal mode",
    status: "active",
    tokenBudget: null,
    tokensUsed: 1234,
    turnsUsed: 3,
    maxTurns: 20,
    stalledTurns: 0,
    evidence: "",
    note: "",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

describe("goal status wording", () => {
  it("names every backend status", () => {
    expect(goalStatusLabel("active")).toBe("进行中");
    expect(goalStatusLabel("verifying")).toBe("校验中");
    expect(goalStatusLabel("paused")).toBe("已暂停");
    expect(goalStatusLabel("blocked")).toBe("已阻塞");
    expect(goalStatusLabel("budget_limited")).toBe("预算用尽");
    expect(goalStatusLabel("complete")).toBe("已完成");
  });

  it("offers resume only from a parked state", () => {
    expect(goalCanResume(goal({ status: "paused" }))).toBe(true);
    expect(goalCanResume(goal({ status: "blocked" }))).toBe(true);
    expect(goalCanResume(goal({ status: "budget_limited" }))).toBe(true);
    expect(goalCanResume(goal({ status: "active" }))).toBe(false);
    expect(goalCanResume(goal({ status: "verifying" }))).toBe(false);
    expect(goalCanResume(goal({ status: "complete" }))).toBe(false);
  });

  it("keeps a completed goal out of the replace warning", () => {
    expect(goalUnfinished(goal({ status: "active" }))).toBe(true);
    expect(goalUnfinished(goal({ status: "complete" }))).toBe(false);
  });

  it("renders turns and tokens with the cap only when one is set", () => {
    expect(goalTurnsLabel(goal())).toBe("续跑 3/20");
    expect(goalTokensLabel(goal())).toBe("1,234 tokens");
    expect(goalTokensLabel(goal({ tokenBudget: 500000 }))).toBe("1,234 / 500,000 tokens");
  });

  it("status text carries the objective, state and the last note", () => {
    const text = goalStatusText(
      goal({ status: "blocked", note: "需要凭据", evidence: "缺少 token" }),
    );
    expect(text).toContain("ship the goal mode");
    expect(text).toContain("已阻塞");
    expect(text).toContain("需要凭据");
    expect(text).toContain("缺少 token");
  });
});

describe("parseTokenBudget", () => {
  it("treats empty as no cap and accepts a positive integer", () => {
    expect(parseTokenBudget("")).toBeNull();
    expect(parseTokenBudget("   ")).toBeNull();
    expect(parseTokenBudget("120000")).toBe(120000);
    expect(parseTokenBudget("1,200_000")).toBe(1200000);
  });

  it("rejects zero, negatives and non-numbers", () => {
    for (const text of ["0", "-5", "1.5", "abc", "1e6"]) {
      expect(parseTokenBudget(text), text).toBe("invalid");
    }
  });
});
