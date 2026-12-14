/**
 * The goal strip.
 *
 * The strip sits above the todo list because a goal outlives the step list:
 * the todo list is the agent's current plan, the goal is what the user asked
 * for and when it counts as done. Setting and editing the objective is the
 * `/goal` command's job (ZCode, codex and grok-build keep the banner read-only
 * too); the buttons here are the same actions as `/goal pause|resume|complete|clear`.
 * Every action calls the backend, which owns the state; nothing is mirrored.
 */

import { useState } from "react";
import type { AgentGoal } from "@/lib/tauri";
import { goalCanResume, goalStatusLabel, goalTokensLabel, goalTurnsLabel } from "./goal";

type GoalAction = "pause" | "resume" | "complete" | "clear";

/**
 * The goal strip pinned above the composer. Collapsed by default: the header
 * answers "what, how far, which state"; the full objective and the evidence
 * are one click away.
 */
export function AgentGoalPanel({
  goal,
  onAction,
}: {
  goal: AgentGoal;
  onAction: (action: GoalAction) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`agent-goal is-${goal.status}`} aria-label="目标">
      <div className="agent-goal-head">
        <button
          className="agent-goal-main"
          aria-expanded={open}
          title={open ? "收起目标" : "展开目标"}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="agent-goal-dot" aria-hidden="true" />
          <span className="agent-goal-label">目标</span>
          <span className="agent-goal-status">{goalStatusLabel(goal.status)}</span>
          <span className="agent-goal-objective">{goal.objective}</span>
          <span className="agent-goal-meta">{goalTurnsLabel(goal)}</span>
          <svg
            className="agent-tool-chevron"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m9 18 6-6-6-6" />
          </svg>
        </button>
        <div className="agent-goal-actions">
          {goalCanResume(goal) && (
            <button
              className="agent-goal-action"
              title="继续目标(开始下一轮续跑)"
              onClick={() => onAction("resume")}
            >
              继续
            </button>
          )}
          {goal.status === "active" && (
            <button
              className="agent-goal-action"
              title="暂停目标(不再自动续跑)"
              onClick={() => onAction("pause")}
            >
              暂停
            </button>
          )}
          <button
            className="agent-goal-action is-danger"
            title="清除目标"
            onClick={() => {
              if (window.confirm("清除目标？清除后不会再自动续跑。")) onAction("clear");
            }}
          >
            <CloseIcon />
          </button>
        </div>
      </div>
      {open && (
        <div className="agent-goal-body">
          <p className="agent-goal-full">{goal.objective}</p>
          <div className="agent-goal-stats">
            <span>{goalTurnsLabel(goal)}</span>
            <span>{goalTokensLabel(goal)}</span>
            {goal.status !== "complete" && (
              <button
                className="agent-goal-force"
                title="跳过独立完成校验，直接标记完成"
                onClick={() => {
                  if (window.confirm("跳过独立校验，直接标记完成？")) onAction("complete");
                }}
              >
                标记完成（跳过校验）
              </button>
            )}
          </div>
          {goal.note.trim() !== "" && <p className="agent-goal-note">{goal.note}</p>}
          {goal.evidence.trim() !== "" && (
            <p className="agent-goal-evidence">证据 / 原因：{goal.evidence}</p>
          )}
        </div>
      )}
    </div>
  );
}

function CloseIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
