/**
 * The built-in `/` commands (Claude Code's LocalCommand subset): panel actions
 * that never reach the model. The command set lives here so the parser and the
 * dispatch cannot disagree about it; the panel supplies what each one does.
 *
 * `/goal` is the only built-in that takes an argument (the objective). The
 * other three stay exact matches so a normal sentence that begins with
 * "/compact now" is still a message, not a command.
 */

import type { Conv } from "@/components/agent/model";
import { goalStatusText, goalUnfinished, parseTokenBudget } from "./goal";

const PLAIN_PATTERN = /^\/(compact|clear|help)$/;
const GOAL_PATTERN = /^\/goal(?:\s+([\s\S]+))?$/;

export interface BuiltinCommand {
  name: "compact" | "clear" | "help" | "goal";
  /** The goal objective or one of its control words; empty for the others. */
  arg: string;
}

/** The built-in command an exact `/name` prompt denotes, or null for a normal message. */
export function parseBuiltinCommand(text: string): BuiltinCommand | null {
  const plain = PLAIN_PATTERN.exec(text);
  if (plain) {
    return { name: plain[1] as BuiltinCommand["name"], arg: "" };
  }
  const goal = GOAL_PATTERN.exec(text);
  if (goal) {
    return { name: "goal", arg: (goal[1] ?? "").trim() };
  }
  return null;
}

export interface BuiltinContext {
  /** Compress the session's context (the panel owns the busy state around it). */
  compact(sessionId: string): Promise<void>;
  /** Open a new session. */
  newSession(): void;
  /** Append a display-only line to the conversation. */
  notice(convKey: string, text: string): void;
  /** Set the session goal; `replace` overrides an unfinished one. A null budget = no cap. */
  setGoal(objective: string, tokenBudget: number | null, replace: boolean): Promise<void>;
  /** Edit the current goal in place, counters kept. A null budget removes the cap. */
  editGoal(objective: string, tokenBudget: number | null): Promise<void>;
  /** pause / resume / complete / clear. */
  goalAction(action: "pause" | "resume" | "complete" | "clear"): Promise<void>;
  /** Asks before an unfinished goal is replaced (the panel supplies the dialog). */
  confirm(message: string): boolean;
}

const GOAL_ACTIONS = ["pause", "resume", "complete", "clear"] as const;
type GoalAction = (typeof GOAL_ACTIONS)[number];

function isGoalAction(word: string): word is GoalAction {
  return (GOAL_ACTIONS as readonly string[]).includes(word);
}

export async function runBuiltinCommand(
  name: string,
  arg: string,
  conv: Conv | null,
  ctx: BuiltinContext,
): Promise<void> {
  switch (name) {
    case "compact": {
      const sid = conv?.sessionId;
      if (sid) await ctx.compact(sid);
      return;
    }
    case "clear":
      ctx.newSession();
      return;
    case "help":
      ctx.notice(
        conv?.key ?? "",
        [
          "可用命令:/compact 压缩上下文 · /clear 新会话 · /help 本说明",
          "目标:/goal <目标> [--budget N] 开始 · /goal 查看状态 · /goal edit <目标> 就地修改 · /goal replace <目标> 替换 · /goal pause|resume|complete|clear",
          "技能:输入 / 加名称加载其指导;文件引用:输入 @ 加路径,内容会随消息附上。",
        ].join("\n"),
      );
      return;
    case "goal": {
      const word = arg.trim();
      const lower = word.toLowerCase();
      if (lower === "" || lower === "status") {
        ctx.notice(
          conv?.key ?? "",
          conv?.goal ? goalStatusText(conv.goal) : "当前会话没有目标。用 /goal <目标> 开始。",
        );
        return;
      }
      if (isGoalAction(lower)) {
        await ctx.goalAction(lower);
        return;
      }
      if (lower === "edit" || lower === "replace") {
        ctx.notice(
          conv?.key ?? "",
          "写法:/goal edit <目标> 就地修改 · /goal replace <目标> 替换当前目标。",
        );
        return;
      }
      // Three forms share one line: `<目标>`, `edit <目标>`, `replace <目标>`,
      // optionally closed by `--budget <tokens>` (grok-build's syntax).
      const mode = lower.startsWith("replace ")
        ? "replace"
        : lower.startsWith("edit ")
          ? "edit"
          : "set";
      let objective = word.slice(mode === "set" ? 0 : mode.length + 1).trim();
      const budgetMatch = /(?:^|\s)--budget(?:\s+(\S+))?\s*$/i.exec(objective);
      let tokenBudget: number | null = null;
      if (budgetMatch) {
        const parsed = budgetMatch[1] === undefined ? "invalid" : parseTokenBudget(budgetMatch[1]);
        if (parsed === "invalid" || parsed === null) {
          ctx.notice(conv?.key ?? "", "token 预算要写正整数:/goal <目标> --budget 50000。");
          return;
        }
        tokenBudget = parsed;
        objective = objective.slice(0, budgetMatch.index).trim();
      }
      if (objective === "") {
        ctx.notice(conv?.key ?? "", "目标不能为空。用 /goal <目标> 开始。");
        return;
      }
      if (mode === "edit") {
        const current = conv?.goal ?? null;
        if (!current) {
          ctx.notice(conv?.key ?? "", "当前会话没有目标,不能就地编辑。用 /goal <目标> 开始。");
          return;
        }
        // An omitted budget keeps the cap the goal already has: the backend's
        // edit takes the whole budget field, and null would drop it.
        await ctx.editGoal(objective, budgetMatch ? tokenBudget : (current.tokenBudget ?? null));
        return;
      }
      let replace = mode === "replace";
      if (!replace && conv?.goal && goalUnfinished(conv.goal)) {
        // Replacing a live goal must be deliberate (codex's confirm-if-exists);
        // a completed one is history and is replaced without asking.
        if (!ctx.confirm(`已有未完成的目标「${conv.goal.objective}」,替换它?`)) return;
        replace = true;
      }
      await ctx.setGoal(objective, tokenBudget, replace);
      return;
    }
    default:
      return;
  }
}
