import { useState } from "react";
import type { AgentJobInfo } from "@/lib/tauri";
import {
  bytesLabel,
  elapsedLabel,
  isRunning,
  jobElapsedMs,
  jobKindLabel,
  jobStatusLabel,
  lastLine,
  visibleJobs,
} from "./jobs";

/**
 * The session's background jobs, pinned above the composer: every detached
 * shell command, subagent run and agent terminal, with its live state.
 *
 * The strip is the user's window into work that continues after the turn that
 * started it: a row says what is running, how long it has run, its last output
 * line, and offers a stop button. It renders nothing when the session never
 * started a background job, so a plain conversation keeps its layout.
 */
export function AgentJobs({
  jobs,
  now,
  onStop,
}: {
  jobs: AgentJobInfo[];
  /** One clock for every row (the panel re-renders it while a job runs). */
  now: number;
  onStop: (id: string) => void;
}) {
  const rows = visibleJobs(jobs);
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  if (rows.length === 0) return null;
  const running = rows.filter(isRunning).length;

  const toggleRow = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="agent-jobs" aria-label="后台任务">
      <button
        className="agent-jobs-head"
        aria-expanded={open}
        title={open ? "收起后台任务" : "展开后台任务"}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="agent-jobs-title">后台任务</span>
        <span className={`agent-jobs-count${running > 0 ? " is-running" : ""}`}>
          {running > 0 ? `${running} 运行中` : `${rows.length} 个`}
        </span>
        <span className="agent-jobs-spacer" />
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
      {open && (
        <div className="agent-jobs-body">
          {rows.map((job) => {
            const active = isRunning(job);
            const showTail = expanded.has(job.id);
            const preview = lastLine(job.tail);
            return (
              <div key={job.id} className={`agent-job${active ? " is-running" : ""}`}>
                <button
                  className="agent-job-row"
                  aria-expanded={showTail}
                  title={showTail ? "收起输出" : (job.outputFile ?? "展开输出")}
                  onClick={() => toggleRow(job.id)}
                >
                  <span className="agent-job-kind">{jobKindLabel(job.kind)}</span>
                  <span className="agent-job-id">{job.id}</span>
                  <span className="agent-job-status" data-state={job.status.state}>
                    {jobStatusLabel(job.status)}
                  </span>
                  <span className="agent-job-elapsed">
                    {active ? elapsedLabel(jobElapsedMs(job, now)) : bytesLabel(job.totalBytes)}
                  </span>
                  <span className="agent-job-label">{job.label}</span>
                  <span className="agent-job-preview">{preview}</span>
                </button>
                {active && (
                  <button
                    className="agent-job-stop"
                    title="停止这个后台任务"
                    aria-label={`停止 ${job.id}`}
                    onClick={() => onStop(job.id)}
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
                      <rect x="7" y="7" width="10" height="10" rx="1.5" />
                    </svg>
                  </button>
                )}
                {showTail && (
                  <pre className="agent-job-tail">{job.tail.slice(-4000) || "(暂无输出)"}</pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
