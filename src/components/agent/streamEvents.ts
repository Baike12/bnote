/**
 * The agent stream reducer: one backend event in, the conversation's entries
 * and its record line out.
 *
 * The panel owns the state (convs, the live turns, the busy flag); this module
 * owns the rules for what an event does to them. It is the single writer of
 * `Turn` (through the pure helpers in `model.ts`) and it decides when a round
 * closes, which is what keeps the interleaved work rows and the per-round
 * record lines in agreement.
 */

import type { AgentEvent } from "@/lib/tauri";
import type { AgentUsage } from "@/study/agentUsage";
import type { ApprovalRequest } from "@/components/agent/ApprovalCard";
import { parseQuestions, type PendingQuestion } from "@/components/agent/QuestionCard";
import {
  appendText,
  appendThinking,
  closeThinking,
  errorTurn,
  findConvBySession,
  newTurn,
  pushToolStep,
  type ChatEntry,
  type CompactBoundary,
  type Conv,
  type Turn,
} from "@/components/agent/model";

export interface StreamContext {
  /** The conversations as they are now (a switched-away session still finds its owner). */
  convs(): Conv[];
  /** convKey -> the live turn (streaming only). */
  turns: Map<string, Turn>;
  /** sessionId -> the conv and record the closing events of a switched-away session must still be written to. */
  sessionIndex: Map<string, { convKey: string; path: string | null; home: boolean }>;
  patchConvs(patch: (prev: Conv[]) => Conv[]): void;
  updateConv(key: string, patch: (c: Conv) => Conv): void;
  /** The single record writer (`transcriptWriter`). */
  persistTurn(convKey: string, turn: Turn, pathOverride?: string, force?: boolean): void;
  /** Mark a new turn in the record, so a wake turn never merges into the turn above it. */
  persistTurnBoundary?(convKey: string): void;
  /** Append the compaction boundary to the record (a local session; the backend records a remote one). */
  persistCompact?(convKey: string, boundary: CompactBoundary): void;
  /** Append the latest request's usage marker to the record (null clears it after a compaction), with the model that served it. */
  persistUsage?(convKey: string, usage: AgentUsage | null, model?: string): void;
  /** The session stopped generating (turn_end / error). */
  clearBusy(sessionId: string): void;
  /**
   * A turn started on the backend — including a wake turn the user did not
   * send (a background job finished and the session resumed itself). The panel
   * must show the same busy state and stop button.
   */
  markBusy?(sessionId: string): void;
  /** The session's whole background-job table after a start/finish/stop. */
  onJobs?(sessionId: string, jobs: Extract<AgentEvent, { type: "jobs" }>["jobs"]): void;
  /** The backend's queue of messages waiting for the next turn. */
  onQueue?(sessionId: string, inputs: Extract<AgentEvent, { type: "input_queue" }>["inputs"]): void;
  /** Append a user line to the local transcript record (a message delivered from the backend queue or steering). */
  persistUserLine?(
    convKey: string,
    text: string,
    images?: Extract<AgentEvent, { type: "user_message" }>["images"],
  ): void;
  /** A user bubble entered the transcript from a backend event: reveal it and cap the turn. */
  afterUserMessage?(convKey: string): void;
  /** One job's live output tail (replaces the old tail, never appends). */
  onJobOutput?(sessionId: string, id: string, tail: string, total: number): void;
  setApproval(approval: ApprovalRequest | null): void;
  setPendingQuestion(question: PendingQuestion | null): void;
  /** The other view answered the card with this request id: retract it everywhere. */
  resolveInteraction?(id: string): void;
  setPlanActive(active: boolean): void;
  /** A whole turn finished successfully: the caller may name the session now. */
  onTurnClosed?(convKey: string): void;
  /** A subagent started (`parentSessionId` is the parent's): the panel adds the row and the agent's conv. */
  onSubagentStart?(
    parentSessionId: string,
    event: Extract<AgentEvent, { type: "subagent_start" }>,
  ): void;
  /** A subagent finished: the panel closes its row. */
  onSubagentEnd?(
    parentSessionId: string,
    event: Extract<AgentEvent, { type: "subagent_end" }>,
  ): void;
  /** The event was handled: let the on-screen transcript follow (scroll). */
  afterEvent(convKey: string): void;
  /**
   * The conv's in-flight turn is being edited away ("edit and resend"): the
   * backend has stopped it and the caller trims its rows, so what this turn
   * still emits must neither be drawn nor recorded. The turn object keeps
   * accumulating, so an event that does belong to the *next* turn (it can only
   * arrive after the caller stopped discarding) is drawn whole.
   */
  discarding?(convKey: string): boolean;
}

export function createStreamHandler(
  ctx: StreamContext,
): (sessionId: string, event: AgentEvent) => void {
  function ensureTurn(convKey: string): Turn {
    let turn = ctx.turns.get(convKey);
    if (!turn) {
      turn = newTurn(Date.now());
      ctx.turns.set(convKey, turn);
    }
    return turn;
  }

  /** A throwing-away turn writes nothing: no row, no record line. */
  function discarded(convKey: string): boolean {
    return ctx.discarding?.(convKey) === true;
  }

  /**
   * One owned status row (context warning, retry state): the backend publishes
   * a state, so the row is updated in place and removed when the state clears
   * (`null`). Never persisted.
   */
  function syncOwnedNotice(convKey: string, id: string, text: string | null): void {
    ctx.updateConv(convKey, (c) => {
      const index = c.entries.findIndex((e) => e.noticeId === id);
      if (text === null) {
        if (index < 0) return c;
        return { ...c, entries: c.entries.filter((e) => e.noticeId !== id) };
      }
      if (index >= 0) {
        if (c.entries[index].text === text) return c;
        return {
          ...c,
          entries: c.entries.map((e, i) => (i === index ? { ...e, text } : e)),
        };
      }
      return {
        ...c,
        entries: [
          ...c.entries,
          { role: "notice", noticeId: id, text, at: Date.now(), items: null },
        ],
      };
    });
  }

  /** The per-delta flush, silenced for a turn that is being discarded. */
  function flush(convKey: string, turn: Turn, force = false): void {
    if (discarded(convKey)) return;
    ctx.persistTurn(convKey, turn, undefined, force);
  }

  /**
   * Replace the turn's streaming draft in place.
   *
   * The draft is found by the turn it belongs to, not by being the last entry:
   * a display-only row (a notice of compaction / a background task / a
   * subagent) can land after the draft while the turn still streams, and
   * matching only the tail appended the whole accumulated text a second time
   * on the next write — the reader saw the same answer twice around the notice.
   */
  function writeEntries(convKey: string, turn: Turn, items: number | null, live = true) {
    if (discarded(convKey)) return;
    ctx.patchConvs((prev) =>
      prev.map((c) => {
        if (c.key !== convKey) return c;
        const entries = c.entries.slice();
        const draft: ChatEntry = {
          role: "assistant",
          text: turn.text,
          at: Date.now(),
          turn,
          items,
          // The transcript keys its streaming state on this flag, never on the
          // entry's position: a notice landing after the draft must not make
          // the running turn look settled.
          draft: live,
        };
        let draftIndex = -1;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i];
          if (entry.role === "assistant" && entry.turn === turn) {
            draftIndex = i;
            break;
          }
        }
        if (draftIndex >= 0) entries[draftIndex] = draft;
        else entries.push(draft);
        return { ...c, entries };
      }),
    );
  }

  /** The turn's end: freeze the clock, hand the draft over and write its tail. */
  function commitTurn(convKey: string, items: number | null) {
    const turn = ctx.turns.get(convKey);
    if (!turn) return;
    // A block still open when the turn ends gets its duration frozen here; the
    // row keeps showing the measured seconds instead of "正在思考" forever.
    closeThinking(turn, Date.now());
    if (turn.turnMs == null && turn.startedAt != null) {
      turn.turnMs = Date.now() - turn.startedAt;
    }
    ctx.turns.delete(convKey);
    // A turn being edited away never lands: no row and no record line — the
    // caller rewinds both to before the prompt.
    if (discarded(convKey)) return;
    writeEntries(convKey, turn, items, false);
    ctx.persistTurn(convKey, turn);
  }

  return function handleAgentEvent(sessionId: string, event: AgentEvent): void {
    const conv = findConvBySession(ctx.convs(), sessionId);
    if (!conv) {
      // The session is no longer in the list (a new material / the old sessions
      // are void after a restart): the streaming deltas are dropped harmlessly,
      // but the **terminating event must clear the busy flag** — otherwise the
      // panel stays on "generating" forever and the next send is silently
      // swallowed by the busy ref. What this round already produced is still
      // written into its own session record: the user only switched away from
      // the material, the answer must not be lost.
      if (event.type === "turn_end" || event.type === "error") {
        const entry = ctx.sessionIndex.get(sessionId);
        if (entry) {
          const turn = ctx.turns.get(entry.convKey);
          if (turn) {
            if (event.type === "error") turn.error = event.message;
            closeThinking(turn, Date.now());
            if (turn.turnMs == null && turn.startedAt != null) {
              turn.turnMs = Date.now() - turn.startedAt;
            }
            ctx.turns.delete(entry.convKey);
            if (!discarded(entry.convKey)) {
              ctx.persistTurn(entry.convKey, turn, entry.path ?? undefined);
            }
          }
          ctx.sessionIndex.delete(sessionId);
        }
        ctx.clearBusy(sessionId);
      }
      return;
    }
    switch (event.type) {
      case "subagent_start": {
        // A child agent's lifecycle, announced on the parent's channel before
        // any of the child's own deltas arrive. They are not part of the
        // conversation's entries: the panel turns them into the overview rows.
        ctx.onSubagentStart?.(sessionId, event);
        break;
      }
      case "subagent_detached": {
        // A foreground agent moved to a background task; its row stays live.
        ctx.updateConv(conv.key, (c) => ({
          ...c,
          agents: (c.agents ?? []).map((run) =>
            run.agentId === event.agentId ? { ...run, background: true } : run,
          ),
        }));
        break;
      }
      case "subagent_end": {
        ctx.onSubagentEnd?.(sessionId, event);
        break;
      }
      case "input_queue": {
        ctx.onQueue?.(sessionId, event.inputs);
        break;
      }
      case "turn_start": {
        // The backend claimed the turn: clear the previous error and open the
        // draft, so the first delta has somewhere to land. A wake turn (a
        // background job finished) arrives this way too, and the panel has to
        // show the busy state and the stop button exactly like a user send.
        // The record keeps the boundary: a wake turn has no user line, so
        // without it a restore would merge it into the turn above and fold
        // that turn's answer as process prose.
        ctx.persistTurnBoundary?.(conv.key);
        ensureTurn(conv.key);
        ctx.markBusy?.(sessionId);
        if (conv.error) ctx.updateConv(conv.key, (c) => ({ ...c, error: undefined }));
        break;
      }
      case "jobs": {
        ctx.onJobs?.(sessionId, event.jobs);
        break;
      }
      case "job_output": {
        ctx.onJobOutput?.(sessionId, event.id, event.tail, event.total);
        break;
      }
      case "user_message": {
        // The backend is the owner of user messages from the admitted path
        // (queue delivery, steering, local send, the phone). An empty clientId
        // is the edit-and-resend local send, which appended its own bubble.
        if (event.clientId === "") break;
        // A steering message lands mid-turn at a safe boundary: the partial
        // assistant rows before it are a finished segment, so close the draft
        // and let the continuation open a fresh entry below the user message.
        if (ctx.turns.has(conv.key)) commitTurn(conv.key, null);
        const at = Date.now();
        ctx.updateConv(conv.key, (c) => ({
          ...c,
          entries: [
            ...c.entries,
            {
              role: "user",
              text: event.text,
              at,
              images: event.images && event.images.length > 0 ? event.images : undefined,
              items: null,
            },
          ],
        }));
        if (conv.origin !== "remote") ctx.persistUserLine?.(conv.key, event.text, event.images);
        ctx.afterUserMessage?.(conv.key);
        break;
      }
      case "origin_changed": {
        // The phone took the session over: from now on the backend recorder is
        // the only writer of this record.
        ctx.updateConv(conv.key, (c) => ({ ...c, origin: "remote" }));
        break;
      }
      case "permission_resolved":
      case "question_resolved": {
        // The other view answered; every panel clears the card parked for this
        // id (a stale card would otherwise ask a question that is gone).
        ctx.resolveInteraction?.(event.id);
        break;
      }
      case "thinking_delta": {
        // A branch being edited away draws and records nothing; letting the
        // delta open a turn here would resurrect it after the rewind lifts.
        if (discarded(conv.key)) break;
        const turn = ensureTurn(conv.key);
        // A delta after a finished tool batch opens the next provider round:
        // what came before is complete, write it before the tail grows.
        flush(conv.key, turn);
        appendThinking(turn, event.text, Date.now());
        writeEntries(conv.key, turn, null);
        break;
      }
      case "thinking_block_end": {
        // The seal is only stored, never shown: it rides on the record line so
        // a restored session replays the thinking block exactly as received.
        const turn = ctx.turns.get(conv.key);
        if (turn) {
          turn.thinkingSeals.push({ end: turn.thinking.length, signature: event.signature });
          closeThinking(turn, Date.now());
        }
        break;
      }
      case "text_delta": {
        if (discarded(conv.key)) break;
        const turn = ensureTurn(conv.key);
        flush(conv.key, turn);
        // The model moved from thinking to writing: the block's duration is
        // now known, and a further thinking delta opens a new row.
        closeThinking(turn, Date.now());
        // The delta joins the timeline where it arrived: narration between two
        // tool batches keeps its place instead of piling up after the last one.
        appendText(turn, event.text);
        writeEntries(conv.key, turn, null);
        break;
      }
      case "tool_start": {
        if (discarded(conv.key)) break;
        const turn = ensureTurn(conv.key);
        // The new call belongs to the next assistant message: the previous
        // round's outputs are all in (the backend runs a batch to completion
        // before the next stream round) — flush it.
        flush(conv.key, turn);
        turn.tools = [...turn.tools, { id: event.id, name: event.name, input: event.input }];
        pushToolStep(turn, event.id, Date.now());
        writeEntries(conv.key, turn, null);
        break;
      }
      case "tool_end": {
        if (discarded(conv.key)) break;
        const turn = ctx.turns.get(conv.key);
        if (!turn) break;
        turn.tools = turn.tools.map((t) =>
          t.id === event.id
            ? {
                ...t,
                output: event.output,
                ok: event.ok,
                images: event.images,
                ...(event.diff ? { diff: event.diff } : {}),
                ...(event.diffStats ? { diffStats: event.diffStats } : {}),
              }
            : t,
        );
        writeEntries(conv.key, turn, null);
        break;
      }
      case "usage": {
        const usage: AgentUsage = {
          input: event.input,
          output: event.output,
          cacheRead: event.cacheRead,
          sessionInput: event.sessionInput,
          sessionCacheRead: event.sessionCacheRead,
          sessionRequests: event.sessionRequests,
          decodeMs: event.decodeMs,
        };
        const request = {
          at: Date.now(),
          model: event.model,
          input: event.input,
          cacheRead: event.cacheRead,
        };
        ctx.updateConv(conv.key, (c) => ({
          ...c,
          usage,
          // Every request that reports usage joins the per-request list in
          // request order; a compaction clears `usage` but not this history.
          usageRequests: [...(c.usageRequests ?? []), request],
          // The request ended: its exact measured speed replaces the live
          // estimate in the same render, so the footer never shows both.
          liveSpeed: undefined,
        }));
        // Persisted per session so switching back to it (or a restart) shows
        // its own context occupancy instead of waiting for the next request.
        ctx.persistUsage?.(conv.key, usage, event.model);
        break;
      }
      case "notice": {
        // A dim status line (subagent / background task). It is display-only:
        // it never reaches the transcript and a restore drops it.
        ctx.updateConv(conv.key, (c) => ({
          ...c,
          entries: [
            ...c.entries,
            { role: "notice", text: event.text, at: Date.now(), items: null },
          ],
        }));
        break;
      }
      case "retry": {
        // A retry that recovers never reaches the panel; a persistent failure
        // shows one row that follows the attempt and disappears on recovery.
        syncOwnedNotice(conv.key, "retry", event.text);
        break;
      }
      case "compact_start": {
        // The composer's spinner gets a label and the strip above it says what
        // is happening: the summary request is a full model call, and an
        // unlabelled pause is what made compaction look silent.
        ctx.updateConv(conv.key, (c) => ({ ...c, compacting: { auto: event.auto } }));
        break;
      }
      case "compact_end": {
        // The boundary is a hard split of the turn: the compaction lands
        // between two model requests, so whatever streamed before it is a
        // finished segment and the continuation opens a fresh entry below.
        commitTurn(conv.key, null);
        const boundary: CompactBoundary = {
          auto: event.auto,
          before: event.before,
          after: event.after,
          summary: event.summary,
          history: event.history,
        };
        ctx.updateConv(conv.key, (c) => ({
          ...c,
          compacting: null,
          // The occupancy of the pre-compaction request is no longer the
          // session's: drop it instead of showing a stale 95% until the next
          // request reports the new figure.
          usage: null,
          entries: [
            ...c.entries,
            {
              role: "compact",
              text: boundary.summary,
              at: Date.now(),
              items: null,
              compact: {
                auto: boundary.auto,
                before: boundary.before,
                after: boundary.after,
                history: boundary.history,
              },
            },
          ],
        }));
        ctx.persistCompact?.(conv.key, boundary);
        ctx.persistUsage?.(conv.key, null);
        break;
      }
      case "compact_failed": {
        // The failure itself reaches the user as the turn's error/toast; this
        // only ends the running state, so a dead operation cannot stick.
        ctx.updateConv(conv.key, (c) => ({ ...c, compacting: null }));
        break;
      }
      case "todos": {
        ctx.updateConv(conv.key, (c) => ({ ...c, todos: event.todos }));
        break;
      }
      case "goal": {
        // The backend owns the goal; the panel only mirrors it. A clear sends
        // null so the strip (and the composer's target button) go away.
        ctx.updateConv(conv.key, (c) => ({ ...c, goal: event.goal }));
        break;
      }
      case "permission_request": {
        ctx.setApproval({
          sessionId,
          id: event.id,
          tool: event.tool,
          input: event.input,
        });
        break;
      }
      case "question": {
        ctx.setPendingQuestion({
          sessionId,
          id: event.id,
          questions: parseQuestions(event.questions),
        });
        break;
      }
      case "plan_mode": {
        ctx.setPlanActive(event.enabled);
        ctx.updateConv(conv.key, (c) => ({
          ...c,
          entries: [
            ...c.entries,
            {
              role: "notice",
              text: event.enabled
                ? "已进入计划模式:先只读调研,计划批准后才改文件"
                : "计划已批准,恢复编辑",
              at: Date.now(),
              items: null,
            },
          ],
        }));
        break;
      }
      case "turn_segment": {
        // The model completed an answer and the backend is continuing the same
        // turn with an injected reminder (a Stop hook block or the todo gate).
        // The streamed draft is a finished answer: close it and open a fresh
        // segment below, so the answer's work run never owns the continuation.
        // Busy stays on (the session is still generating) and the title still
        // waits for turn_end. The record keeps the boundary for the same
        // reason a wake turn does: without it a restore would merge the
        // continuation into the answer's turn.
        if (discarded(conv.key)) break;
        const answer = ctx.turns.get(conv.key);
        if (!answer) break;
        // An empty round (no text, no tools) simply continues the same draft.
        if (answer.steps.length === 0 && answer.text === "") break;
        commitTurn(conv.key, null);
        ctx.persistTurnBoundary?.(conv.key);
        break;
      }
      case "turn_end": {
        // The reason is what the user needs to read: a turn they stopped must
        // not be labelled as one that finished.
        const ended = ctx.turns.get(conv.key);
        if (ended) ended.stopReason = event.reason;
        commitTurn(conv.key, event.items);
        // The title is seeded from the message this turn answered: a turn being
        // edited away never names the session.
        if (!discarded(conv.key)) ctx.onTurnClosed?.(conv.key);
        ctx.updateConv(conv.key, (c) =>
          c.compacting || c.liveSpeed !== undefined
            ? { ...c, compacting: null, liveSpeed: undefined }
            : c,
        );
        ctx.clearBusy(sessionId);
        break;
      }
      case "error": {
        const turn = ctx.turns.get(conv.key);
        if (turn) {
          turn.error = event.message;
          commitTurn(conv.key, event.items);
        } else if (!discarded(conv.key)) {
          const failed = errorTurn(event.message);
          ctx.updateConv(conv.key, (c) => ({
            ...c,
            entries: [
              ...c.entries,
              {
                role: "assistant",
                text: "",
                at: Date.now(),
                items: event.items > 0 ? event.items : null,
                turn: failed,
              },
            ],
          }));
          ctx.persistTurn(conv.key, failed);
        }
        ctx.updateConv(conv.key, (c) =>
          c.compacting || c.liveSpeed !== undefined
            ? { ...c, compacting: null, liveSpeed: undefined }
            : c,
        );
        ctx.clearBusy(sessionId);
        break;
      }
    }
    ctx.afterEvent(conv.key);
  };
}
