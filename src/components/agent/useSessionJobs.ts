import { useCallback, useEffect, useState } from "react";
import { agentApi, type AgentJobInfo } from "@/lib/tauri";
import { applyJobOutput } from "./jobs";

/**
 * The background-job table of the conversations this panel has shown.
 *
 * Keyed by session id, because a panel holds more than one session (a
 * switched-away one keeps its strip). The backend's `jobs` event is the only
 * writer after the initial read, so nothing here polls.
 */
export function useSessionJobs(
  sessionIds: readonly (string | null)[],
  showToast: (msg: string) => void,
) {
  const [jobsBySession, setJobsBySession] = useState<Record<string, AgentJobInfo[]>>({});
  /** One clock for the running rows (their elapsed labels re-render each second). */
  const [jobsNow, setJobsNow] = useState(() => Date.now());

  const anyRunning = Object.values(jobsBySession).some((list) =>
    list.some((job) => job.status.state === "running"),
  );

  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => setJobsNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [anyRunning]);

  // The initial tables of the sessions on screen; `jobs` events keep them
  // current afterwards, so this never has to poll.
  const idsKey = sessionIds.filter((id): id is string => Boolean(id)).join("|");
  useEffect(() => {
    if (!idsKey) return;
    let alive = true;
    for (const sessionId of idsKey.split("|")) {
      void agentApi
        .jobs(sessionId)
        .then((list) => {
          if (alive) setJobsBySession((prev) => ({ ...prev, [sessionId]: list }));
        })
        .catch(() => {
          // A session that is gone (the app restarted) has no table; the strip
          // stays empty rather than showing a stale one.
        });
    }
    return () => {
      alive = false;
    };
  }, [idsKey]);

  const jobsFor = useCallback(
    (sessionId: string | null) => (sessionId ? (jobsBySession[sessionId] ?? []) : []),
    [jobsBySession],
  );

  const onJobs = useCallback((id: string, list: AgentJobInfo[]) => {
    setJobsBySession((prev) => ({ ...prev, [id]: list }));
  }, []);

  const onJobOutput = useCallback((id: string, jobId: string, tail: string, total: number) => {
    setJobsBySession((prev) =>
      prev[id] ? { ...prev, [id]: applyJobOutput(prev[id], jobId, tail, total) } : prev,
    );
  }, []);

  /** The strip's stop button: the backend kills the process group / closes the terminal and emits `jobs`. */
  const stopJob = useCallback(
    (id: string, jobId: string) => {
      void agentApi.stopJob(id, jobId).catch((e) => {
        showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
      });
    },
    [showToast],
  );

  return { jobsFor, jobsNow, onJobs, onJobOutput, stopJob };
}
