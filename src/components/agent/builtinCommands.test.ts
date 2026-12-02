import { describe, expect, it, vi } from "vitest";
import type { Conv } from "@/components/agent/model";
import { parseBuiltinCommand, runBuiltinCommand, type BuiltinContext } from "./builtinCommands";

/**
 * Built-in `/` commands are panel actions that never reach the model. The
 * plain three are exact matches; `/goal` is the one command with an argument
 * (the objective or a control word).
 */

function conv(key: string, sessionId: string | null): Conv {
  // The built-ins read only these two fields (and the goal for /goal status).
  return { key, sessionId } as unknown as Conv;
}

function context() {
  const calls: string[] = [];
  const compact = vi.fn(async (sessionId: string) => {
    calls.push(`compact:${sessionId}`);
  });
  const newSession = vi.fn(() => {
    calls.push("newSession");
  });
  const notice = vi.fn((key: string, _text: string) => {
    calls.push(`notice:${key}`);
  });
  const setGoal = vi.fn(async (objective: string, replace: boolean) => {
    calls.push(`setGoal:${objective}:${replace}`);
  });
  const goalAction = vi.fn(async (action: string) => {
    calls.push(`goalAction:${action}`);
  });
  const ctx: BuiltinContext = { compact, newSession, notice, setGoal, goalAction };
  return { ctx, calls, compact, newSession, notice, setGoal, goalAction };
}

describe("parseBuiltinCommand", () => {
  it("recognizes the plain built-ins", () => {
    expect(parseBuiltinCommand("/compact")).toEqual({ name: "compact", arg: "" });
    expect(parseBuiltinCommand("/clear")).toEqual({ name: "clear", arg: "" });
    expect(parseBuiltinCommand("/help")).toEqual({ name: "help", arg: "" });
  });

  it("recognizes /goal with and without an argument", () => {
    expect(parseBuiltinCommand("/goal")).toEqual({ name: "goal", arg: "" });
    expect(parseBuiltinCommand("/goal ship the feature")).toEqual({
      name: "goal",
      arg: "ship the feature",
    });
    expect(parseBuiltinCommand("/goal pause")).toEqual({ name: "goal", arg: "pause" });
  });

  it("leaves extra text on the plain commands, a different case or no slash to the model", () => {
    for (const text of [
      "/compact now",
      "/compact ",
      "/clear\n",
      "/help me",
      "/Compact",
      "/Goal x",
      "compact",
      " /help",
      "/restart",
      "",
    ]) {
      expect(parseBuiltinCommand(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("runBuiltinCommand", () => {
  it("compacts the current session by id", async () => {
    const { ctx, calls, compact } = context();
    await runBuiltinCommand("compact", "", conv("main", "session-1"), ctx);
    expect(compact).toHaveBeenCalledWith("session-1");
    expect(calls).toEqual(["compact:session-1"]);
  });

  it("does nothing on compact when the session has not started", async () => {
    const { ctx, compact } = context();
    await runBuiltinCommand("compact", "", conv("main", null), ctx);
    await runBuiltinCommand("compact", "", null, ctx);
    expect(compact).not.toHaveBeenCalled();
  });

  it("clear starts a new session", async () => {
    const { ctx, calls, compact, newSession } = context();
    await runBuiltinCommand("clear", "", conv("main", "s"), ctx);
    expect(newSession).toHaveBeenCalledTimes(1);
    expect(compact).not.toHaveBeenCalled();
    expect(calls).toEqual(["newSession"]);
  });

  it("help lists the goal commands too", async () => {
    const { ctx, notice } = context();
    await runBuiltinCommand("help", "", conv("session-key", "s"), ctx);
    const [key, text] = notice.mock.calls[0] ?? ["", ""];
    expect(key).toBe("session-key");
    expect(text).toContain("/compact");
    expect(text).toContain("/goal");
    expect(text).toContain("/clear");
  });

  it("help without a conversation still explains the commands", async () => {
    const { ctx, notice } = context();
    await runBuiltinCommand("help", "", null, ctx);
    expect(notice.mock.calls[0]?.[0]).toBe("");
  });

  it("goal with an objective sets it; 'replace' overrides an unfinished one", async () => {
    const { ctx, setGoal, notice } = context();
    await runBuiltinCommand("goal", "ship it", conv("main", "s"), ctx);
    expect(setGoal).toHaveBeenCalledWith("ship it", false);
    await runBuiltinCommand("goal", "replace ship it again", conv("main", "s"), ctx);
    expect(setGoal).toHaveBeenLastCalledWith("ship it again", true);
    expect(notice).not.toHaveBeenCalled();
  });

  it("goal with a control word drives the goal instead of setting one", async () => {
    const { ctx, goalAction, setGoal } = context();
    for (const action of ["pause", "resume", "complete", "clear"]) {
      await runBuiltinCommand("goal", action, conv("main", "s"), ctx);
    }
    expect(goalAction.mock.calls.map(([action]) => action)).toEqual([
      "pause",
      "resume",
      "complete",
      "clear",
    ]);
    expect(setGoal).not.toHaveBeenCalled();
  });

  it("goal status (or a bare /goal) reports the current goal as a notice", async () => {
    const { ctx, notice, setGoal } = context();
    const withGoal = {
      key: "k",
      sessionId: "s",
      goal: {
        objective: "ship",
        status: "active",
        turnsUsed: 2,
        maxTurns: 20,
        tokensUsed: 100,
        tokenBudget: null,
        note: "",
        evidence: "",
      },
    } as unknown as Conv;
    await runBuiltinCommand("goal", "", withGoal, ctx);
    await runBuiltinCommand("goal", "status", withGoal, ctx);
    expect(notice).toHaveBeenCalledTimes(2);
    expect(notice.mock.calls[0]?.[1]).toContain("ship");
    expect(notice.mock.calls[0]?.[1]).toContain("进行中");
    await runBuiltinCommand("goal", "", conv("k", "s"), ctx);
    expect(notice.mock.calls[2]?.[1]).toContain("没有目标");
    expect(setGoal).not.toHaveBeenCalled();
  });

  it("ignores an unknown name without touching the context", async () => {
    const { ctx, calls } = context();
    await runBuiltinCommand("restart", "", conv("main", "s"), ctx);
    expect(calls).toEqual([]);
  });
});
