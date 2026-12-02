/** The panel's goal actions: thin calls that write the backend's answer back. */

import { useCallback } from "react";
import { agentApi, type AgentGoal } from "@/lib/tauri";
import type { Conv } from "./model";

type GoalAction = "pause" | "resume" | "complete" | "clear";

export function useGoal({
  activeConv,
  updateConv,
  showToast,
}: {
  activeConv: Conv | null;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  showToast: (msg: string) => void;
}) {
  const sessionId = activeConv?.sessionId ?? null;
  const convKey = activeConv?.key ?? null;
  const apply = useCallback(
    (goal: AgentGoal | null) => {
      if (convKey) updateConv(convKey, (conv) => ({ ...conv, goal }));
    },
    [convKey, updateConv],
  );
  const fail = useCallback(
    (e: unknown) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")),
    [showToast],
  );

  const setGoal = useCallback(
    async (objective: string, tokenBudget: number | null, replace: boolean) => {
      if (!sessionId) {
        showToast("会话还没就绪，请稍后再试");
        return false;
      }
      try {
        apply(await agentApi.setGoal(sessionId, objective, tokenBudget, replace));
        return true;
      } catch (e) {
        fail(e);
        return false;
      }
    },
    [sessionId, apply, fail, showToast],
  );

  const editGoal = useCallback(
    async (objective: string, tokenBudget: number | null) => {
      if (!sessionId) {
        showToast("会话还没就绪，请稍后再试");
        return false;
      }
      try {
        apply(await agentApi.editGoal(sessionId, objective, tokenBudget));
        return true;
      } catch (e) {
        fail(e);
        return false;
      }
    },
    [sessionId, apply, fail, showToast],
  );

  const goalAction = useCallback(
    async (action: GoalAction) => {
      if (!sessionId) {
        showToast("会话还没就绪，请稍后再试");
        return;
      }
      try {
        apply(await agentApi.goalAction(sessionId, action));
      } catch (e) {
        fail(e);
      }
    },
    [sessionId, apply, fail, showToast],
  );

  return { setGoal, editGoal, goalAction };
}
