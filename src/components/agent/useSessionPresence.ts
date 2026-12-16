import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { agentApi, type AgentQueuedInput } from "@/lib/tauri";
import type { ApprovalRequest } from "./ApprovalCard";
import type { PendingQuestion } from "./QuestionCard";
import type { Conv } from "./model";

/**
 * Which backend sessions this panel is streaming right now.
 *
 * A panel holds more than one while a session runs in the background (another
 * session of the same project was opened), so the flag is a set, never one id.
 * `busyRef` is the same set readable from long-lived callbacks without a stale
 * closure.
 */
export function useBusySessions() {
  const [busySessions, setBusySessions] = useState<ReadonlySet<string>>(() => new Set());
  const busyRef = useRef<Set<string>>(new Set());

  const publishBusy = useCallback(() => {
    setBusySessions(new Set(busyRef.current));
  }, []);

  /** The backend session started a turn. */
  const markBusy = useCallback(
    (sessionId: string) => {
      if (busyRef.current.has(sessionId)) return;
      busyRef.current.add(sessionId);
      publishBusy();
    },
    [publishBusy],
  );

  /** The backend session's turn ended (or failed): it is no longer generating. */
  const markIdle = useCallback(
    (sessionId: string) => {
      if (!busyRef.current.delete(sessionId)) return;
      publishBusy();
    },
    [publishBusy],
  );

  return { busySessions, busyRef, markBusy, markIdle };
}

/**
 * The backend-owned queue of messages waiting for the next turn, per session.
 * The strip is a view of this; a queue event for a background session still
 * updates its own entry. The hook owns the queue's mutations too, so the strip
 * and the composer's empty-Enter gesture take one path.
 */
export function useInputQueue(
  sessionIds: readonly (string | null)[],
  showToast: (msg: string) => void,
) {
  const [queues, setQueues] = useState<Record<string, AgentQueuedInput[]>>({});
  const setQueue = useCallback((sessionId: string, inputs: AgentQueuedInput[]) => {
    setQueues((prev) => {
      const next = { ...prev };
      if (inputs.length === 0) delete next[sessionId];
      else next[sessionId] = inputs;
      return next;
    });
  }, []);
  // A panel shows the main session and, while its auxiliary popup is open, a
  // second session: both tables are read once when they appear, the stream's
  // `queue` event keeps them current afterwards.
  const idsKey = sessionIds.filter((id): id is string => Boolean(id)).join("|");
  useEffect(() => {
    if (!idsKey) return;
    let alive = true;
    for (const sessionId of idsKey.split("|")) {
      void agentApi
        .queuedInputs(sessionId)
        .then((inputs) => {
          if (alive) setQueue(sessionId, inputs);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [idsKey, setQueue]);
  const queueFor = useCallback(
    (sessionId: string | null) => (sessionId ? (queues[sessionId] ?? EMPTY_QUEUE) : EMPTY_QUEUE),
    [queues],
  );
  const fail = useCallback(
    (e: unknown) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")),
    [showToast],
  );
  const removeQueued = useCallback(
    (sessionId: string | null, id: number) => {
      if (!sessionId) return;
      void agentApi.removeQueuedInput(sessionId, id).catch(fail);
    },
    [fail],
  );
  const sendQueuedNow = useCallback(
    (sessionId: string | null, id: number) => {
      if (!sessionId) return;
      void agentApi.sendQueuedNow(sessionId, id).catch(fail);
    },
    [fail],
  );
  const queuedCount = Object.values(queues).reduce((n, list) => n + list.length, 0);
  return { queuedCount, setQueue, queueFor, removeQueued, sendQueuedNow };
}

/** Stable empty queue so a session without pending inputs keeps one identity per render. */
const EMPTY_QUEUE: AgentQueuedInput[] = [];

export type PanelInteraction =
  { kind: "approval"; approval: ApprovalRequest } | { kind: "question"; question: PendingQuestion };

/**
 * convKey -> the backend interaction parked on the user (a tool approval or
 * `ask_user_question`). Keyed by conversation, not held as one panel-wide
 * card: two sessions can be waiting at once in the background, and activating
 * one must show its own card.
 */
export function useInteractions(convsRef: RefObject<Conv[]>) {
  const [interactions, setInteractions] = useState<Record<string, PanelInteraction>>({});

  /** Park an approval/question on its own conversation (a background session must not steal the visible card). */
  const setInteraction = useCallback(
    (sessionId: string, entry: PanelInteraction) => {
      setInteractions((prev) => {
        const conv = convsRef.current.find((c) => c.sessionId === sessionId);
        if (!conv) return prev;
        return { ...prev, [conv.key]: entry };
      });
    },
    [convsRef],
  );

  /** The other view answered (or the turn ended): drop the card by request id, wherever it was parked. */
  const resolveInteraction = useCallback((id: string) => {
    setInteractions((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [key, entry] of Object.entries(prev)) {
        const entryId = entry.kind === "approval" ? entry.approval.id : entry.question.id;
        if (entryId === id) changed = true;
        else next[key] = entry;
      }
      return changed ? next : prev;
    });
  }, []);

  /** Drop every interaction of a session (abort / terminal event): no channel is left to answer it. */
  const clearSessionInteractions = useCallback(
    (sessionId: string) => {
      setInteractions((prev) => {
        const keys = new Set(
          convsRef.current.filter((c) => c.sessionId === sessionId).map((c) => c.key),
        );
        if (!Object.keys(prev).some((key) => keys.has(key))) return prev;
        const next: typeof prev = {};
        for (const [key, entry] of Object.entries(prev)) if (!keys.has(key)) next[key] = entry;
        return next;
      });
    },
    [convsRef],
  );

  return { interactions, setInteraction, resolveInteraction, clearSessionInteractions };
}
