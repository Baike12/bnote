/**
 * The goal strip and editor.
 *
 * The strip sits above the todo list because a goal outlives the step list:
 * the todo list is the agent's current plan, the goal is what the user asked
 * for and when it counts as done. Every action here calls the backend, which
 * owns the state; nothing is mirrored locally.
 */

import { useEffect, useRef, useState } from "react";
import type { AgentGoal } from "@/lib/tauri";
import {
  goalCanResume,
  goalStatusLabel,
  goalTokensLabel,
  goalTurnsLabel,
  goalUnfinished,
  parseTokenBudget,
} from "./goal";

type GoalAction = "pause" | "resume" | "complete" | "clear";

/**
 * The goal strip pinned above the composer. Collapsed by default: the header
 * answers "what, how far, which state"; the full objective and the evidence
 * are one click away.
 */
export function AgentGoalPanel({
  goal,
  onAction,
  onEdit,
}: {
  goal: AgentGoal;
  onAction: (action: GoalAction) => void;
  onEdit: () => void;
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
          <button className="agent-goal-action" title="编辑目标" onClick={onEdit}>
            <PencilIcon />
          </button>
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

/** The composer-footer button plus its editor popover. */
export function AgentGoalButton({
  goal,
  capable,
  open,
  setOpen,
  onSet,
  onEdit,
}: {
  goal: AgentGoal | null;
  /** Study sessions have no `UpdateGoal` and cannot close a goal. */
  capable: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  onSet: (objective: string, tokenBudget: number | null, replace: boolean) => Promise<boolean>;
  onEdit: (objective: string, tokenBudget: number | null) => Promise<boolean>;
}) {
  if (!capable) return null;
  return (
    <div className="agent-goal-slot">
      <button
        className={`agent-goal-btn${goal ? " is-set" : ""}`}
        title={goal && goalUnfinished(goal) ? "编辑会话目标" : "设置会话目标"}
        onClick={() => setOpen(!open)}
      >
        <TargetIcon />
        目标
      </button>
      {open && (
        <GoalEditor
          goal={goal}
          onClose={() => setOpen(false)}
          onSubmit={(objective, budget) =>
            // An unfinished goal is edited in place (counters kept); a
            // completed one is replaced by a new goal.
            goal && goalUnfinished(goal)
              ? onEdit(objective, budget)
              : onSet(objective, budget, goal !== null)
          }
        />
      )}
    </div>
  );
}

/** The objective + optional token budget. Submits one field (the parent decides set vs edit). */
function GoalEditor({
  goal,
  onClose,
  onSubmit,
}: {
  goal: AgentGoal | null;
  onClose: () => void;
  onSubmit: (objective: string, tokenBudget: number | null) => Promise<boolean>;
}) {
  const [objective, setObjective] = useState(goal?.objective ?? "");
  const [budget, setBudget] = useState(goal?.tokenBudget ? String(goal.tokenBudget) : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  // A completed goal is history: the form starts a new one.
  const editing = goal !== null && goalUnfinished(goal);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  const submit = async () => {
    const text = objective.trim();
    if (text === "") {
      setError("目标不能为空");
      return;
    }
    const parsed = parseTokenBudget(budget);
    if (parsed === "invalid") {
      setError("预算要写正整数 token 数，留空表示不限制");
      return;
    }
    setBusy(true);
    const ok = await onSubmit(text, parsed);
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <div
      className="agent-goal-editor"
      ref={ref}
      role="dialog"
      aria-label={editing ? "编辑目标" : "设置目标"}
    >
      <div className="agent-goal-editor-title">{editing ? "编辑目标" : "开始一个目标"}</div>
      <textarea
        autoFocus
        value={objective}
        maxLength={4000}
        placeholder="这个会话要达成什么？写清验收标准，模型会一直工作到它被验证完成。"
        onChange={(e) => {
          setObjective(e.target.value);
          if (error) setError("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <input
        value={budget}
        inputMode="numeric"
        placeholder="token 预算（留空不限制）"
        onChange={(e) => {
          setBudget(e.target.value);
          if (error) setError("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {editing && (
        <div className="agent-goal-editor-hint">保存会就地修改当前目标，续跑计数保留。</div>
      )}
      {error !== "" && <div className="agent-goal-editor-error">{error}</div>}
      <div className="agent-goal-editor-actions">
        <button onClick={onClose} disabled={busy}>
          取消
        </button>
        <button className="is-primary" onClick={() => void submit()} disabled={busy}>
          {editing ? "保存" : "开始目标"}
        </button>
      </div>
    </div>
  );
}

function TargetIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4.5" />
      <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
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
