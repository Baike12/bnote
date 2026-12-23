import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import type { AgentEvent } from "@/lib/tauri";
import { agentConvKey, applyEnd, applyStart, newSubagentRun } from "./subagents";
import { followTranscript, measureTurnCap, setScrollTop } from "./panelScroll";
import { createStreamPacer, type StreamPacer } from "./streamPacer";
import { createLiveSpeedMeter, type LiveSpeedMeter } from "./liveSpeed";
import type { ApprovalRequest } from "./ApprovalCard";
import type { PendingQuestion } from "./QuestionCard";
import type { Conv, Turn } from "./model";
import type { TranscriptWriter } from "./transcriptWriter";
import type { PanelInteraction } from "./useSessionPresence";
import type { StreamContext } from "./streamEvents";
import { useAgentStream } from "./useAgentStream";

/**
 * The scroll state a mounted conversation view lends to the streaming path:
 * the panel owns the sessions, each conversation view owns its own scroller.
 */
export interface ScrollOwner {
  scrollRef: RefObject<HTMLDivElement | null>;
  followRef: RefObject<boolean>;
  lastFollowPosRef: RefObject<number | null>;
  turnCapRef: RefObject<number | null>;
}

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
  onQueue: NonNullable<StreamContext["onQueue"]>;
  setInteraction: (sessionId: string, entry: PanelInteraction) => void;
  resolveInteraction: (id: string) => void;
  setPlanActive: Dispatch<SetStateAction<boolean>>;
  titleSeedRef: RefObject<Map<string, string>>;
  generateTitle: (convKey: string, seed: string) => void;
  discardingRef: RefObject<Set<string>>;
  /** Whether the conversation is displayed right now (main panel or auxiliary popup). */
  isVisibleConv: (convKey: string) => boolean;
  /** The scroll state of the view showing this conversation, or null when no view mounts it. */
  scrollOwnerFor: (convKey: string) => ScrollOwner | null;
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
    onQueue,
    setInteraction,
    resolveInteraction,
    setPlanActive,
    titleSeedRef,
    generateTitle,
    discardingRef,
    isVisibleConv,
    scrollOwnerFor,
  } = args;

  const handleAgentEvent = useAgentStream({
    convs: () => convsRef.current,
    turns: turnsRef.current,
    sessionIndex: sessionIndexRef.current,
    patchConvs: setConvs,
    updateConv,
    persistTurn: writer.persistTurn,
    persistTurnBoundary: writer.persistTurnBoundary,
    persistCompact: writer.persistCompact,
    persistUsage: writer.persistUsageLine,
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
    onQueue,
    persistUserLine: (convKey, text, images) =>
      writer.persistUserLine(convKey, {
        type: "user",
        at: Date.now(),
        text,
        images: images && images.length > 0 ? images : undefined,
      }),
    afterUserMessage: (convKey) => {
      if (!isVisibleConv(convKey)) return;
      requestAnimationFrame(() => {
        if (!isVisibleConv(convKey)) return;
        const owner = scrollOwnerFor(convKey);
        const scroller = owner?.scrollRef.current;
        if (!owner || !scroller) return;
        owner.followRef.current = true;
        owner.lastFollowPosRef.current = null;
        owner.turnCapRef.current = measureTurnCap(scroller);
        setScrollTop(scroller, scroller.scrollHeight);
      });
    },
    setApproval: (approval: ApprovalRequest | null) => {
      if (approval) setInteraction(approval.sessionId, { kind: "approval", approval });
    },
    setPendingQuestion: (question: PendingQuestion | null) => {
      if (question) setInteraction(question.sessionId, { kind: "question", question });
    },
    resolveInteraction,
    setPlanActive,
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
      //
      // The update is flushed synchronously and `convsRef` is written inside
      // it: the child's first delta can be dispatched on the very next frame,
      // and `findConvBySession` reads that ref — a passive effect copying the
      // state afterwards is one render too late for it.
      const now = Date.now();
      flushSync(() => {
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
          let next: Conv[];
          if (existing) {
            // SendMessage resumed an agent that already ran: keep its
            // transcript and flip its row back to running.
            next = withRow.map((c) => (c.key === childKey ? { ...c, agent: nextRun } : c));
          } else {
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
            next = [...withRow, child];
          }
          convsRef.current = next;
          return next;
        });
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
      if (isVisibleConv(convKey) && turnsRef.current.has(convKey)) {
        const conv = convsRef.current.find((c) => c.key === convKey);
        const sessionId = conv && !conv.agent ? conv.sessionId : null;
        if (sessionId) markBusy(sessionId);
      }
      // Stream auto-scroll, only for the conversation that is on screen: a
      // background session's reply must never move the view the user reads.
      requestAnimationFrame(() => {
        if (!isVisibleConv(convKey)) return;
        const owner = scrollOwnerFor(convKey);
        const scroller = owner?.scrollRef.current;
        if (!owner || !scroller || !owner.followRef.current) return;
        owner.lastFollowPosRef.current =
          followTranscript(scroller, owner.turnCapRef.current) ?? owner.lastFollowPosRef.current;
      });
    },
    discarding: (convKey) => discardingRef.current.has(convKey),
  });

  // The provider delivers chunks in bursts (a chunk can hold tens of
  // characters, and a burst lands in one JS task); painting them directly made
  // the display granularity equal to the arrival granularity. The pacer keeps
  // the reducer synchronous in content but reveals the queued text one frame
  // at a time (see `./streamPacer`), so the screen never jumps by a whole
  // chunk.
  const pacerRef = useRef<StreamPacer | null>(null);
  if (!pacerRef.current) {
    pacerRef.current = createStreamPacer(
      (sessionId, event) => handleAgentEvent(sessionId, event),
      typeof requestAnimationFrame === "function"
        ? { schedule: (frame) => requestAnimationFrame(frame) }
        : undefined,
    );
  }
  useEffect(() => () => pacerRef.current?.dispose(), []);

  // The footer's live speed reads the raw arrivals, not the paced ones: the
  // pacer's display clock is ~120 ms behind the network.
  const meterRef = useRef<LiveSpeedMeter | null>(null);
  if (!meterRef.current) meterRef.current = createLiveSpeedMeter();

  useEffect(() => {
    let off: (() => void) | undefined;
    // Wrapped in try/catch: the browser harness has no Tauri event bridge and
    // `listen` throws synchronously there (a rejected promise would not catch
    // that), while the panel itself still renders.
    void (async () => {
      try {
        off = await listen<{ sessionId: string; event: AgentEvent }>("agent-event", (event) => {
          const { sessionId, event: payload } = event.payload;
          const live = meterRef.current?.observe(sessionId, payload) ?? null;
          if (live !== null) {
            const conv = convsRef.current.find((c) => c.sessionId === sessionId);
            if (conv) updateConv(conv.key, (c) => ({ ...c, liveSpeed: live }));
          }
          pacerRef.current?.accept(sessionId, payload);
        });
      } catch {
        // No stream events in this environment.
      }
    })();
    return () => off?.();
  }, [convsRef, updateConv]);

  // The reveal clock is rAF: a hidden/occluded webview pauses it, and the
  // whole tail (and its `turn_end`, the only event that writes the last round
  // to disk) would sit unpublished while the network keeps sending. Reveal
  // everything when the page hides or goes away — the reader is not watching,
  // so a jump costs nothing and the record stays durable.
  useEffect(() => {
    const flush = () => pacerRef.current?.flush();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, []);

  return {
    /**
     * Cut a session's unshown branch away ("edit and resend" rewound it): the
     * queued tail must not land after the rewrite, and a card parked for the
     * stopped branch must not survive it.
     */
    dropStream: (sessionId: string) => {
      pacerRef.current?.dropSession(sessionId);
      clearSessionInteractions(sessionId);
    },
  };
}
