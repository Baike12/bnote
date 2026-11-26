/**
 * The one-line statistics of a turn's work section (ZCode's
 * `formatAssistantSummaryStatistics`): how much was looked at, run and
 * changed, plus the single icon that stands for the whole group.
 *
 * The counting rules are ZCode's: explore and run count calls, change counts
 * distinct files (two edits to one file are one file). The wording flips from
 * present to past tense when the turn settles.
 */

import { canonicalToolName } from "./toolSummary";

export interface WorkStats {
  /** Files read, patterns searched, pages fetched (per call, no dedup). */
  explore: number;
  /** Shell commands run. */
  run: number;
  /** Distinct files written or edited. */
  change: number;
}

/** The representative icon: the most consequential family the group touched. */
export type WorkIcon = "edit" | "terminal" | "search" | "brain";

/** Tools whose call is one "looked at" item. */
const EXPLORE = new Set(["Read", "Glob", "Grep", "WebFetch", "LS"]);
/** Tools that run something. */
const RUN = new Set(["Bash"]);
/** Tools that change a file. */
const CHANGE = new Set(["Edit", "Write", "NotebookEdit"]);

function pathOf(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const value = record.file_path ?? record.path ?? record.notebook_path;
  return typeof value === "string" ? value : "";
}

/** The counts of one turn's tool calls, deduped exactly where ZCode dedups. */
export function workStats(tools: { name: string; input?: unknown }[]): WorkStats {
  const files = new Set<string>();
  let explore = 0;
  let run = 0;
  for (const tool of tools) {
    const name = canonicalToolName(tool.name);
    if (EXPLORE.has(name)) explore++;
    else if (RUN.has(name)) run++;
    else if (CHANGE.has(name)) {
      const path = pathOf(tool.input);
      if (path) files.add(path);
    }
  }
  return { explore, run, change: files.size };
}

/** The icon that stands for a group: a change outranks a command outranks a read. */
export function workIcon(stats: WorkStats): WorkIcon {
  if (stats.change > 0) return "edit";
  if (stats.run > 0) return "terminal";
  if (stats.explore > 0) return "search";
  return "brain";
}

/**
 * The header text: "已查阅 2 项，已执行 2 命令，已修改 2 文件" when settled,
 * the same in present tense while running, "思考" when the group only thought.
 */
export function workStatsLabel(stats: WorkStats, completed: boolean): string {
  const parts: string[] = [];
  if (stats.explore > 0) {
    parts.push(`${completed ? "已" : ""}查阅 ${stats.explore} 项`);
  }
  if (stats.run > 0) {
    parts.push(`${completed ? "已" : ""}执行 ${stats.run} 命令`);
  }
  if (stats.change > 0) {
    parts.push(`${completed ? "已" : ""}修改 ${stats.change} 文件`);
  }
  return parts.length === 0 ? "思考" : parts.join("，");
}
