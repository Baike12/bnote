import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { listen } from "@tauri-apps/api/event";
import type { AgentEvent } from "@/lib/tauri";
import { agentConvKey, applyEnd, applyStart, newSubagentRun } from "./subagents";
import { followTranscript } from "./panelScroll";
import { createStreamBatcher, type StreamBatcher } from "./streamBatcher";
import type { ApprovalRequest } from "./ApprovalCard";
import type { PendingQuestion } from "./QuestionCard";
import type { Conv, Turn } from "./model";
import type { TranscriptWriter } from "./transcriptWriter";
import type { PanelInteraction } from "./useSessionPresence";
import type { StreamContext } from "./streamEvents";
import { useAgentStream } from "./useAgentStream";

/**
 * The event handler wiring: what a backend event does to this panel's
 * conversations, plus the Tauri subscription that feeds it.
 */
export function usePanelStream(args: {
  convsRef: RefObject<Conv[]>;
  turnsRef: RefObject<Map<string, Turn>>;
  sessionIndexRef: RefObject<Map<string, { convKey: string; path: string | null; home: boolean }>>;
  setConvs: Dispatch<SetStateAction<Conv[]>>;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  writer: TranscriptWriter;
  clearSessionInteractions: (sessionId: string) => void;
  markIdle: (sessionId: string) => void;
  markBusy: (sessionId: string) => void;
  onJobs: NonNullable<StreamContext["onJobs"]>;
  onJobOutput: NonNullable<StreamContext["onJobOutput"]>;
  setInteraction: (sessionId: string, entry: PanelInteraction) => void;
  resolveInteraction: (id: string) => void;
  setPlanActive: Dispatch<SetStateAction<boolean>>;
  onToolEdited: NonNullable<StreamContext["onToolEdited"]>;
  titleSeedRef: RefObject<Map<string, string>>;
  generateTitle: (convKey: string, seed: string) => void;
  activeKeyRef: RefObject<string | null>;
  discardingRef: RefObject<Set<string>>;
  scrollRef: RefObject<HTMLDivElement | null>;
  followRef: RefObject<boolean>;
  lastFollowPosRef: RefObject<number | null>;
  turnCapRef: RefObject<number | null>;
}) {
  const {
    convsRef,
    turnsRef,
    sessionIndexRef,
    setConvs,
    updateConv,
    writer,
    clearSessionInteractions,
    markIdle,
    markBusy,
    onJobs,
    onJobOutput,
    setInteraction,
    resolveInteraction,
    setPlanActive,
    onToolEdited,
    titleSeedRef,
    generateTitle,
    activeKeyRef,
    discardingRef,
    scrollRef,
    followRef,
    lastFollowPosRef,
    turnCapRef,
  } = args;

  const handleAgentEvent = useAgentStream({
    convs: () => convsRef.current,
    turns: turnsRef.current,
    sessionIndex: sessionIndexRef.current,
    patchConvs: setConvs,
    updateConv,
    persistTurn: writer.persistTurn,
    persistCompact: writer.persistCompact,
    clearBusy: (sessionId) => {
      // A terminal event closes every parked card of this session: the
      // backend dropped its channel, so nothing could answer it any more.
      clearSessionInteractions(sessionId);
      markIdle(sessionId);
    },
    // A wake turn (a background job finished) starts on the backend with no
    // local send: the busy state must come from the event or the panel shows
    // a stop button that never appears — and a send that gets refused.
    markBusy,
    onJobs,
    onJobOutput,
    setApproval: (approval: ApprovalRequest | null) => {
      if (approval) setInteraction(approval.sessionId, { kind: "approval", approval });
    },
    setPendingQuestion: (question: PendingQuestion | null) => {
      if (question) setInteraction(question.sessionId, { kind: "question", question });
    },
    resolveInteraction,
    setPlanActive,
    onToolEdited,
    onTurnClosed: (convKey) => {
      // The first round succeeded: name the session after its own first
      // message (the local fallback title holds the line until then).
      const seed = titleSeedRef.current.get(convKey);
      if (!seed) return;
      titleSeedRef.current.delete(convKey);
      generateTitle(convKey, seed);
    },
    onSubagentStart: (parentSessionId, event) => {
      // The child's own deltas are routed by its session id, so the panel
      // first gives it a conv of its own; the row in the parent's strip and
      // that conv are written in the same update (one owner each).
      const now = Date.now();
      setConvs((prev) => {
        const owner = prev.find((c) => c.sessionId === parentSessionId);
        if (!owner) return prev;
        const childKey = agentConvKey(owner.key, event.agentId);
        const nextRun = newSubagentRun(event, owner.key, now);
        const withRow = prev.map((c) =>
          c.key === owner.key
            ? { ...c, agents: applyStart(c.agents ?? [], event, owner.key, now) }
            : c,
        );
        const existing = withRow.find((c) => c.key === childKey);
        if (existing) {
          // SendMessage resumed an agent that already ran: keep its
          // transcript and flip its row back to running.
          return withRow.map((c) => (c.key === childKey ? { ...c, agent: nextRun } : c));
        }
        const child: Conv = {
          key: childKey,
          sessionId: event.agentId,
          entries: [],
          label: nextRun.label,
          parent: owner.key,
          basedOn: nextRun.label,
          forkAt: 0,
          titleSource: "first-message",
          mcpErrors: [],
          transcriptPath: null,
          sessionFileId: null,
          model: null,
          usage: null,
          compacting: null,
          todos: [],
          goal: null,
          agent: nextRun,
        };
        return [...withRow, child];
      });
    },
    onSubagentEnd: (parentSessionId, event) => {
      const now = Date.now();
      setConvs((prev) => {
        const closed = prev.map((c) =>
          c.agent && c.agent.agentId === event.agentId
            ? { ...c, agent: applyEnd([c.agent], event, now)[0] }
            : c,
        );
        return closed.map((c) =>
          c.sessionId === parentSessionId && c.agents
            ? { ...c, agents: applyEnd(c.agents, event, now) }
            : c,
        );
      });
    },
    afterEvent: (convKey) => {
      // An event of the conversation on screen proves its session is
      // generating. This restores the flag when an edit's rewind raced it:
      // the stopped turn's terminal event may arrive after the panel already
      // marked the replacement turn busy, and clearing it there would leave
      // the box showing Send while a reply streams.
      if (activeKeyRef.current === convKey && turnsRef.current.has(convKey)) {
        const conv = convsRef.current.find((c) => c.key === convKey);
        const sessionId = conv && !conv.agent ? conv.sessionId : null;
        if (sessionId) markBusy(sessionId);
      }
      // Stream auto-scroll, only for the conversation that is on screen: a
      // background session's reply must never move the view the user reads.
      requestAnimationFrame(() => {
        const scroller = scrollRef.current;
        if (!scroller || !followRef.current || activeKeyRef.current !== convKey) return;
        lastFollowPosRef.current =
          followTranscript(scroller, turnCapRef.current) ?? lastFollowPosRef.current;
      });
    },
    discarding: (convKey) => discardingRef.current.has(convKey),
  });

  // The provider streams far more deltas than the display can paint: merging
  // them into one dispatch per frame keeps every markdown parse, KaTeX run and
  // scroll measurement off the per-token path (see `./streamBatcher`). The
  // reducer itself stays untouched — a merged delta carries the same text.
  const batcherRef = useRef<StreamBatcher | null>(null);
  if (!batcherRef.current) {
    batcherRef.current = createStreamBatcher(
      (sessionId, event) => handleAgentEvent(sessionId, event),
      typeof requestAnimationFrame === "function"
        ? (flush) => requestAnimationFrame(flush)
        : undefined,
    );
  }
  useEffect(() => () => batcherRef.current?.dispose(), []);

  useEffect(() => {
    let off: (() => void) | undefined;
    // Wrapped in try/catch: the browser harness has no Tauri event bridge and
    // `listen` throws synchronously there (a rejected promise would not catch
    // that), while the panel itself still renders.
    void (async () => {
      try {
        off = await listen<{ sessionId: string; event: AgentEvent }>("agent-event", (event) => {
          batcherRef.current?.accept(event.payload.sessionId, event.payload.event);
        });
      } catch {
        // No stream events in this environment.
      }
    })();
    return () => off?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
