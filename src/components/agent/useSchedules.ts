/**
 * The scheduled-task panel's data: the backend's list, the mutation calls,
 * and the two events it broadcasts (`schedule-changed` after any change,
 * `schedule-ran` when a run finishes).
 *
 * The backend is the single writer; this hook never mirrors task order or
 * counters locally — every mutation re-reads or receives the authoritative
 * list.
 */

import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { agentApi, type ScheduleDraft, type ScheduledTask } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";

interface RanPayload {
  title?: string;
  ok?: boolean;
  error?: string | null;
}

export function useSchedules() {
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      setTasks(await agentApi.schedules());
      setError("");
    } catch (e) {
      setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const keep = (fn: () => void) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    };
    void listen<{ tasks?: ScheduledTask[] }>("schedule-changed", (event) => {
      if (event.payload?.tasks) setTasks(event.payload.tasks);
      else void refresh();
    }).then(keep);
    void listen<RanPayload>("schedule-ran", (event) => {
      const { title, ok, error } = event.payload ?? {};
      useAppStore
        .getState()
        .showToast(
          ok
            ? `定时任务已完成:${title ?? ""}`
            : `定时任务失败:${title ?? ""}${error ? `(${error})` : ""}`,
        );
      void refresh();
    }).then(keep);
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [refresh]);

  const create = useCallback(
    async (draft: ScheduleDraft): Promise<boolean> => {
      try {
        await agentApi.scheduleCreate(draft);
        setError("");
        await refresh();
        return true;
      } catch (e) {
        setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
        return false;
      }
    },
    [refresh],
  );

  const update = useCallback(
    async (id: string, draft: ScheduleDraft): Promise<boolean> => {
      try {
        await agentApi.scheduleUpdate(id, draft);
        setError("");
        await refresh();
        return true;
      } catch (e) {
        setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
        return false;
      }
    },
    [refresh],
  );

  const remove = useCallback(
    async (id: string): Promise<void> => {
      try {
        await agentApi.scheduleDelete(id);
        await refresh();
      } catch (e) {
        setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
      }
    },
    [refresh],
  );

  const action = useCallback(
    async (id: string, act: "pause" | "resume" | "run_now"): Promise<void> => {
      try {
        await agentApi.scheduleAction(id, act);
        await refresh();
      } catch (e) {
        setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
      }
    },
    [refresh],
  );

  return { tasks, error, loading, refresh, create, update, remove, action };
}
