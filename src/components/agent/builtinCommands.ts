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
import { goalStatusText } from "./goal";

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
  /** Set the session goal; `replace` overrides an unfinished one. */
  setGoal(objective: string, replace: boolean): Promise<void>;
  /** pause / resume / complete / clear. */
  goalAction(action: "pause" | "resume" | "complete" | "clear"): Promise<void>;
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
          "目标:/goal <目标> 开始 · /goal pause|resume|complete|clear · /goal 查看状态",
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
      const replace = lower.startsWith("replace ");
      const objective = replace ? word.slice("replace ".length).trim() : word;
      if (objective === "") {
        ctx.notice(conv?.key ?? "", "目标不能为空。");
        return;
      }
      await ctx.setGoal(objective, replace);
      return;
    }
    default:
      return;
  }
}
