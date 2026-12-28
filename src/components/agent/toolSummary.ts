/**
 * One-line summaries for the tool cards (ZCode's renderer family, reduced to
 * the shapes bnote emits). Pure input→label so the cards stay cheap during
 * streaming and the logic is unit-testable outside the component tree.
 *
 * The canonical vocabulary is Claude Code's (`Read`/`Edit`/`Bash`/…); legacy
 * snake_case names from restored transcripts resolve to the same labels.
 */

import type { AgentDiffRow, AgentDiffStats } from "@/lib/tauri";
import { diffCounts } from "./fileDiff";

export interface ToolSummary {
  /** The category word of the title row ("正在读取" while running, "已读取" after). */
  kind: string;
  /** The primary text: what the call touched (a path, a pattern, a command). */
  primary: string;
  /**
   * The file name the row shows as a chip, with the language's own icon. The
   * row also shows the resolved absolute path right after it; `primary`
   * carries that path. Null when the call is not about a file.
   */
  file: string | null;
  /** For Edit/Write: the real +N/−N line counts ZCode shows next to the name. */
  diff: { added: number; removed: number } | null;
}

const LEGACY_NAMES: Record<string, string> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  list_files: "LS",
  glob: "Glob",
  grep: "Grep",
  bash: "Bash",
  bash_output: "TaskOutput",
  bash_kill: "TaskStop",
  todo: "TodoWrite",
  task: "Agent",
  todo_read: "TodoRead",
  task_create: "TaskCreate",
  task_update: "TaskUpdate",
  task_list: "TaskList",
  task_get: "TaskGet",
  send_message: "SendMessage",
  ask_user_question: "AskUserQuestion",
  read_url: "WebFetch",
  skill: "Skill",
};

function inputOf(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The first path-ish field of the input (CC's `file_path` then `path`). */
function pathOf(input: Record<string, unknown>): string {
  return str(input.file_path) || str(input.path) || str(input.notebook_path);
}

/** One entry of an `invest_indicators` request: its indicator name, upper-cased for the row. */
function indicatorName(item: unknown): string {
  if (typeof item !== "object" || item === null || !("name" in item)) return "";
  return typeof item.name === "string" ? item.name.toUpperCase() : "";
}

const PERIOD_LABEL: Record<string, string> = { week: "周线", month: "月线" };

/** The chip text of a path: the last segment (the tooltip carries the rest). */
function fileNameOf(path: string): string | null {
  if (!path) return null;
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut < 0 ? trimmed : trimmed.slice(cut + 1);
}

/**
 * The absolute path a file tool touched. The model may pass a path relative to
 * the session's working directory (the project for coding, the vault for the
 * other modes, matching `ToolContext::resolve` on the backend); the row always
 * names the file the way the disk does. `~` paths stay as written — the renderer
 * has no user home to expand them to. `..` and `.` collapse lexically, the same
 * normalization the backend applies before opening the file.
 */
export function absoluteFilePath(path: string, root: string | null = null): string {
  if (!path) return "";
  if (path === "~" || path.startsWith("~/")) return path;
  let joined: string;
  if (path.startsWith("/")) joined = path;
  else if (root) joined = `${root.replace(/\/+$/, "")}/${path}`;
  else return path;
  const segments: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return `/${segments.join("/")}`;
}

/** The +N/−N of an edit's own strings, from a real line diff. */
function diffOfChange(before: string, after: string): ToolSummary["diff"] {
  const counts = diffCounts(before, after);
  if (counts.added === 0 && counts.removed === 0) return null;
  return counts;
}

/**
 * The +N/−N of the applied diff the backend returned. Exact totals win over
 * counting the (capped) rows; `undefined` means no applied diff is available
 * and the caller should fall back to the call's arguments.
 */
function appliedCounts(
  rows: AgentDiffRow[] | undefined,
  stats: AgentDiffStats | undefined,
): ToolSummary["diff"] | undefined {
  if (stats) {
    return stats.added === 0 && stats.removed === 0 ? null : { ...stats };
  }
  if (!rows || rows.length === 0) return undefined;
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "add") added += 1;
    else if (row.kind === "remove") removed += 1;
  }
  if (added === 0 && removed === 0) return undefined;
  return { added, removed };
}

function changeDiff(
  rows: AgentDiffRow[] | undefined,
  stats: AgentDiffStats | undefined,
  before: string,
  after: string,
): ToolSummary["diff"] {
  const applied = appliedCounts(rows, stats);
  return applied !== undefined ? applied : diffOfChange(before, after);
}

/** The tool's canonical name (Claude Code's vocabulary); legacy names resolve to it. */
export function canonicalToolName(name: string): string {
  return LEGACY_NAMES[name] ?? name;
}

/**
 * An MCP call's `mcp__<server>__<tool>` split into its halves (null for a
 * built-in tool). The server name may contain a single underscore; only `__`
 * separates (the backend's `mcp::split_name` does the same).
 */
export function mcpToolName(name: string): { server: string; tool: string } | null {
  const rest = name.startsWith("mcp__") ? name.slice(5) : "";
  const cut = rest.indexOf("__");
  if (cut <= 0 || cut >= rest.length - 2) return null;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) };
}

/**
 * Every tool call opens: its arguments and result are what the user reviews,
 * and a one-line summary is a label, not a record. The only exception is a
 * call with no name to show at all.
 */
export function toolCanExpand(name: string): boolean {
  return canonicalToolName(name).trim().length > 0;
}

/**
 * Meta-tools absorbed silently, the way CC hides ToolSearch and Codex skips
 * its client tool_search call: the model fetches a deferred schema with them,
 * but the schema is an implementation detail, not an action the reader took.
 * The call stays in the record (restore needs it); only the row disappears.
 */
export function isSilentTool(name: string): boolean {
  return canonicalToolName(name) === "ToolSearch";
}

/**
 * An Agent tool's result is addressed to the *model*: it carries the agent id
 * so a later SendMessage can continue that agent. The card is read by the
 * user, who needs the report and nothing else, so the id line is dropped
 * before display (the raw output on disk keeps it verbatim).
 */
export function stripAgentTrailer(output: string): string {
  return output
    .split("\n")
    .filter((line) => !line.startsWith("agentId: "))
    .join("\n")
    .trimEnd();
}

/**
 * The summary of one tool call; unknown tools fall back to their own name.
 * `fileRoot` is the session's working directory, used to resolve a relative
 * file path so the row can show where the file really lives.
 */
export function toolSummary(
  name: string,
  input: unknown,
  running: boolean,
  appliedDiff?: AgentDiffRow[],
  appliedStats?: AgentDiffStats,
  fileRoot: string | null = null,
): ToolSummary {
  const canonical = canonicalToolName(name);
  const inp = inputOf(input);
  const kind = (live: string, done: string) => (running ? live : done);
  /** A file row: the resolved absolute path, its file name as the chip. */
  const fileRow = (live: string, done: string, path: string): ToolSummary => {
    const absolute = absoluteFilePath(path, fileRoot);
    return {
      kind: kind(live, done),
      primary: absolute,
      file: fileNameOf(absolute),
      diff: null,
    };
  };
  // An MCP call is named `mcp__server__tool`; the row reads "server · tool"
  // instead of the raw qualified name, which repeats the prefix on every row.
  const mcp = mcpToolName(name);
  if (mcp) {
    return {
      kind: kind("正在调用 MCP", "已调用 MCP"),
      primary: `${mcp.server} · ${mcp.tool}`,
      file: null,
      diff: null,
    };
  }
  switch (canonical) {
    case "Read":
      return fileRow("正在读取", "已读取", pathOf(inp));
    case "Write":
      return {
        ...fileRow("正在写入", "已写入", pathOf(inp)),
        diff: changeDiff(appliedDiff, appliedStats, "", str(inp.content)),
      };
    case "Edit":
      return {
        ...fileRow("正在编辑", "已编辑", pathOf(inp)),
        diff: changeDiff(appliedDiff, appliedStats, str(inp.old_string), str(inp.new_string)),
      };
    case "NotebookEdit":
      return {
        ...fileRow("正在编辑", "已编辑", pathOf(inp)),
        diff: changeDiff(appliedDiff, appliedStats, str(inp.old_source), str(inp.new_source)),
      };
    case "Bash": {
      const command = str(inp.command).replace(/\s+/g, " ").trim();
      return {
        kind: kind("正在执行", "已执行"),
        primary: command,
        file: null,
        diff: null,
      };
    }
    case "Glob":
      return {
        kind: kind("正在搜索", "已搜索"),
        primary: str(inp.pattern),
        file: null,
        diff: null,
      };
    case "Grep":
      return {
        kind: kind("正在搜索", "已搜索"),
        primary: str(inp.pattern),
        file: null,
        diff: null,
      };
    case "LS":
      return {
        kind: kind("正在读取", "已读取"),
        primary: str(inp.path) || "项目文件",
        file: null,
        diff: null,
      };
    case "WebFetch":
      return {
        kind: kind("正在获取", "已获取"),
        primary: str(inp.url),
        file: null,
        diff: null,
      };
    case "TodoWrite": {
      const todos = Array.isArray(inp.todos) ? inp.todos.length : 0;
      return {
        kind: kind("更新任务清单", "任务清单"),
        primary: `${todos} 项`,
        file: null,
        diff: null,
      };
    }
    case "TodoRead":
      return { kind: "查看任务清单", primary: "", file: null, diff: null };
    case "Agent":
      return {
        kind: kind("派发子代理", "子代理"),
        primary: str(inp.description) || str(inp.subagent_type) || "通用",
        file: null,
        diff: null,
      };
    case "SendMessage":
      return { kind: kind("正在发消息", "发消息"), primary: str(inp.to), file: null, diff: null };
    case "TaskCreate":
      return { kind: "任务", primary: str(inp.subject), file: null, diff: null };
    case "TaskUpdate":
      return {
        kind: "任务",
        primary: str(inp.taskId) || str(inp.task_id),
        file: null,
        diff: null,
      };
    case "TaskList":
      return { kind: "任务", primary: "全部任务", file: null, diff: null };
    case "TaskGet":
      return {
        kind: "任务",
        primary: str(inp.taskId) || str(inp.task_id),
        file: null,
        diff: null,
      };
    case "TaskOutput":
      return {
        kind: kind("正在读取输出", "后台输出"),
        primary: str(inp.task_id ?? inp.id) ? `#${str(inp.task_id ?? inp.id)}` : "",
        file: null,
        diff: null,
      };
    case "TaskStop":
      return {
        kind: "停止任务",
        primary: str(inp.task_id ?? inp.id) ? `#${str(inp.task_id ?? inp.id)}` : "",
        file: null,
        diff: null,
      };
    case "Skill":
      return {
        kind: kind("正在加载技能", "技能"),
        primary: str(inp.skill) || str(inp.name),
        file: null,
        diff: null,
      };
    case "AskUserQuestion":
      return { kind: "提问", primary: "等待你的选择", file: null, diff: null };
    case "EnterPlanMode":
      return { kind: kind("进入计划模式", "计划模式"), primary: "", file: null, diff: null };
    case "ExitPlanMode":
      return { kind: kind("提交计划", "计划"), primary: "", file: null, diff: null };
    case "preview_html":
      return fileRow("正在预览", "预览", pathOf(inp));
    case "read_study_content":
      return { kind: kind("正在读取", "已读取"), primary: "当前材料", file: null, diff: null };
    case "read_skill":
      return { kind: kind("正在读取技能", "技能"), primary: "当前标的", file: null, diff: null };
    case "invest_instruments":
      return {
        kind: kind("正在查找标的", "标的"),
        primary:
          str(inp.query) ||
          (str(inp.sector) ? `板块 ${str(inp.sector)}` : "") ||
          (inp.watch === true ? "自选" : "全部"),
        file: null,
        diff: null,
      };
    case "invest_quote":
      return {
        kind: kind("正在读取行情", "行情"),
        primary: str(inp.scope) || "当前标的",
        file: null,
        diff: null,
      };
    case "invest_price_history":
      return {
        kind: kind("正在读取K线", "K线"),
        primary: [str(inp.scope) || "当前标的", PERIOD_LABEL[str(inp.period)]]
          .filter(Boolean)
          .join(" · "),
        file: null,
        diff: null,
      };
    case "invest_technicals":
      return {
        kind: kind("正在计算技术面", "技术面"),
        primary: str(inp.scope) || "当前标的",
        file: null,
        diff: null,
      };
    case "invest_indicators": {
      const names = Array.isArray(inp.indicators)
        ? inp.indicators.map(indicatorName).filter(Boolean).join(", ")
        : "";
      return {
        kind: kind("正在计算指标", "技术指标"),
        primary: names,
        file: null,
        diff: null,
      };
    }
    case "invest_calc":
      return {
        kind: kind("正在计算", "计算"),
        primary: str(inp.expression),
        file: null,
        diff: null,
      };
    case "invest_returns_risk":
      return {
        kind: kind("正在计算风险收益", "风险收益"),
        primary: str(inp.scope) || "当前标的",
        file: null,
        diff: null,
      };
    case "invest_fundamentals":
      return {
        kind: kind("正在读取财务", "财务数据"),
        primary: str(inp.scope) || "当前标的",
        file: null,
        diff: null,
      };
    case "invest_fund_flow":
      return {
        kind: kind("正在读取资金流", "资金流向"),
        primary: str(inp.scope) || "当前标的",
        file: null,
        diff: null,
      };
    case "invest_events":
      return {
        kind: kind("正在读取事件", "事件"),
        primary: str(inp.scope) || "当前标的",
        file: null,
        diff: null,
      };
    case "invest_docs":
      return {
        kind: kind("正在查阅文档", "本地文档"),
        primary: str(inp.path) || str(inp.query) || str(inp.scope) || "本地文档",
        file: null,
        diff: null,
      };
    case "invest_record_forecast":
      return {
        kind: kind("正在记录预测", "预测"),
        primary: str(inp.direction),
        file: null,
        diff: null,
      };
    default:
      return { kind: kind("正在调用", canonical), primary: "", file: null, diff: null };
  }
}

/** Duration label in ZCode's two-unit style ("1 分 30 秒", "12 秒"). */
export function workDurationLabel(ms: number | null): string {
  if (ms == null || ms <= 0) return "";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 时 ${minutes % 60} 分`;
}
