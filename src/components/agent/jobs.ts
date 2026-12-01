/**
 * The session's background tasks, as the panel shows them.
 *
 * The backend is the single owner of the table: a `jobs` event carries the
 * whole thing after any start/finish/stop, and `job_output` replaces one row's
 * live tail (never appends — a dropped chunk must not leave a hole). The table
 * holds background tasks only: a foreground command is a supervision job on the
 * Rust side (timeout promotion, process-group kill, cwd tracking), and its
 * result belongs to the tool card that ran it. The rules here decide what a row
 * says; they are pure so the panel does not carry them.
 */

import type { AgentJobInfo } from "@/lib/tauri";

export function isRunning(job: AgentJobInfo): boolean {
  return job.status.state === "running";
}

/**
 * The rows to draw, in start order: only the jobs that are still running.
 * A finished job is history — the strip is a window into work that continues
 * after the turn, and the transcript already recorded its output when it
 * finished, so keeping finished rows there would bury the live ones.
 */
export function runningJobs(jobs: AgentJobInfo[]): AgentJobInfo[] {
  return jobs.filter(isRunning);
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
