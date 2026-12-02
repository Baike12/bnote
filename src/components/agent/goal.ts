/**
 * The goal strip's pure rules: status wording, progress, and what the user may
 * do next. The backend owns the state; the panel only renders these functions,
 * so the strip and `/goal status` can never disagree.
 */

import type { AgentGoal, AgentGoalStatus } from "@/lib/tauri";

const LABELS: Record<AgentGoalStatus, string> = {
  active: "进行中",
  verifying: "校验中",
  paused: "已暂停",
  blocked: "已阻塞",
  budget_limited: "预算用尽",
  complete: "已完成",
};

export function goalStatusLabel(status: AgentGoalStatus): string {
  return LABELS[status];
}

/** A status the user can resume from (paused/blocked, or a budget window). */
export function goalCanResume(goal: AgentGoal): boolean {
  return goal.status === "paused" || goal.status === "blocked" || goal.status === "budget_limited";
}

/** A goal still owns the session: a new one replaces it only on confirmation. */
export function goalUnfinished(goal: AgentGoal): boolean {
  return goal.status !== "complete";
}

export function goalTurnsLabel(goal: AgentGoal): string {
  return `续跑 ${goal.turnsUsed}/${goal.maxTurns}`;
}

export function goalTokensLabel(goal: AgentGoal): string {
  const used = goal.tokensUsed.toLocaleString("en-US");
  return goal.tokenBudget === null
    ? `${used} tokens`
    : `${used} / ${goal.tokenBudget.toLocaleString("en-US")} tokens`;
}

/** `/goal` with no argument: the whole state in a few lines. */
export function goalStatusText(goal: AgentGoal): string {
  const lines = [
    `目标: ${goal.objective}`,
    `状态: ${goalStatusLabel(goal.status)} (${goal.status})`,
    goalTurnsLabel(goal),
    `用量: ${goalTokensLabel(goal)}`,
  ];
  if (goal.note.trim()) lines.push(`备注: ${goal.note.trim()}`);
  if (goal.evidence.trim()) lines.push(`证据/原因: ${goal.evidence.trim()}`);
  return lines.join("\n");
}

/**
 * The budget input: empty = no token cap, a positive integer = a cap.
 * Returns null for empty, "invalid" for anything that is not a positive
 * integer. (The backend treats 0 as "no cap"; the editor never sends it.)
 */
export function parseTokenBudget(text: string): number | null | "invalid" {
  const value = text.trim().replace(/[,_\s]/g, "");
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return "invalid";
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return "invalid";
  return parsed;
}
