/**
 * The session's background jobs, as the panel shows them.
 *
 * The backend is the single owner of the table: a `jobs` event carries the
 * whole thing after any start/finish/stop, and `job_output` replaces one row's
 * live tail (never appends — a dropped chunk must not leave a hole). The rules
 * here decide what a row says and how many finished rows stay on screen; they
 * are pure so the panel does not carry them.
 */

import type { AgentJobInfo } from "@/lib/tauri";

export type AgentJobStatus = AgentJobInfo["status"];

/** How many finished rows the strip keeps; running rows are always shown. */
const KEPT_FINISHED = 4;

export function isRunning(job: AgentJobInfo): boolean {
  return job.status.state === "running";
}

/**
 * The rows to draw, in start order: every running job, plus the most recent
 * finished ones. An interrupted job (the app died under it) counts as finished
 * — it is history, not work.
 */
export function visibleJobs(jobs: AgentJobInfo[]): AgentJobInfo[] {
  let budget = KEPT_FINISHED;
  const keep = new Set<string>();
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    if (isRunning(jobs[i])) continue;
    if (budget === 0) break;
    keep.add(jobs[i].id);
    budget -= 1;
  }
  return jobs.filter((job) => isRunning(job) || keep.has(job.id));
}

/** One live-output event: replace the row's tail (the event carries the whole tail). */
export function applyJobOutput(
  jobs: AgentJobInfo[],
  id: string,
  tail: string,
  total: number,
): AgentJobInfo[] {
  let hit = false;
  const next = jobs.map((job) => {
    if (job.id !== id) return job;
    hit = true;
    return { ...job, tail, totalBytes: total };
  });
  return hit ? next : jobs;
}

/** 运行中 / 完成 · exit 0 / 失败 · exit 2 / 已停止 / 已中断. */
export function jobStatusLabel(status: AgentJobStatus): string {
  switch (status.state) {
    case "running":
      return "运行中";
    case "done":
      return status.ok ? `完成 · exit ${status.code}` : `失败 · exit ${status.code}`;
    case "stopped":
      return "已停止";
    case "interrupted":
      return "已中断";
  }
}

/** 命令 / 子代理 / 终端. */
export function jobKindLabel(kind: AgentJobInfo["kind"]): string {
  switch (kind) {
    case "shell":
      return "命令";
    case "agent":
      return "子代理";
    case "terminal":
      return "终端";
  }
}

/** Elapsed milliseconds since the job started (frozen once it ends). */
export function jobElapsedMs(job: AgentJobInfo, now: number): number {
  return Math.max(0, now - job.startedAt);
}

/** `12s` / `2m 5s` / `1h 2m`. */
export function elapsedLabel(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The last non-empty line of a tail — the one-line preview of a row. */
export function lastLine(tail: string): string {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return "";
}

/** `1.4 KB`, capped at one decimal. */
export function bytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
