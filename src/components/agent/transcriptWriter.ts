/**
 * The session record writer: every append to one conv's transcript goes
 * through this module, in queue order.
 *
 * Two files' worth of state used to live beside the panel for this: the append
 * chain (two concurrent IPC writes to one file can land out of order — and a
 * title rewrite racing an append silently drops the line) and the "metadata
 * line already written" flag. Both are private bookkeeping of the writer, so
 * they live here; the panel only tells it where a conv's record is.
 */

import type { SessionModelConfig } from "@/lib/tauri";
import type { AgentUsage } from "@/study/agentUsage";
import { transcriptIO } from "@/study/transcriptIO";
import {
  assistantRoundLine,
  compactLine,
  serializeTranscript,
  usageLine,
  userWriteLines,
  type TranscriptUserLine,
} from "@/study/transcript";
import {
  thinkingSealFor,
  thinkingSecondsAt,
  type CompactBoundary,
  type Turn,
} from "@/components/agent/model";

export interface TranscriptWriterDeps {
  /** Where this conv's record file is (null while there is none yet). */
  pathOf(convKey: string): string | undefined;
  /** Whether the record lives in the agent home (`~/.bnote`) instead of the vault. */
  homeOf(convKey: string): boolean;
  /** The model config snapshot of the session (written into the metadata line). */
  modelOf(convKey: string): SessionModelConfig | null;
  /** Remote sessions are recorded by the Rust backend; the frontend must not write them. */
  originOf(convKey: string): "local" | "remote" | undefined;
  /** The saved-session list changed (the history drawer reads it). */
  refreshSessions(): void;
}

export interface TranscriptWriter {
  /**
   * Queue a mutation of one record. Appends are fire-and-forget for the UI,
   * but every mutation of a file chains through here, so the file order is the
   * mutation order (single writer per record).
   */
  enqueue(convKey: string, op: () => Promise<unknown>, warn: string): void;
  /** Append the user message the moment the backend accepted the send. */
  persistUserLine(convKey: string, user: TranscriptUserLine): void;
  /** Flush the turn's finished tail (one line per provider round). */
  persistTurn(convKey: string, turn: Turn, pathOverride?: string, force?: boolean): void;
  /** Mark the start of a new turn in the record (a wake turn writes no user line). */
  persistTurnBoundary(convKey: string): void;
  /**
   * Append the model a session switched to. The record stays append-only; a
   * restore takes the last such line, so the session continues on the model it
   * ended on.
   */
  persistModelLine(convKey: string, model: SessionModelConfig): void;
  /**
   * Append the marker of an "edit and resend": the conversation is `keep`
   * lines long, the branch after it is dismissed on every later read.
   */
  persistRewind(convKey: string, keep: number): void;
  /**
   * Append a compaction boundary (the summary the model continued from).
   * Display metadata: a restore draws the row and still reseeds the full
   * conversation from the record.
   */
  persistCompact(convKey: string, boundary: CompactBoundary): void;
  /** Append the latest request's context usage (or null after a compaction), with the model that served it. */
  persistUsageLine(convKey: string, usage: AgentUsage | null, model?: string): void;
  /** Start path: the metadata line is (or a restored record already has it) on disk. */
  markMetaWritten(convKey: string, written: boolean): void;
}

export function createTranscriptWriter(deps: TranscriptWriterDeps): TranscriptWriter {
  /** convKey -> the tail of that record's mutation chain. */
  const chains = new Map<string, Promise<void>>();
  /** convKey -> whether the metadata line (title + model snapshot) is already on disk. */
  const metaWritten = new Map<string, boolean>();
  /** convKey -> a turn started; its first written assistant line carries `turnStart`. */
  const pendingTurnStart = new Set<string>();

  function enqueue(convKey: string, op: () => Promise<unknown>, warn: string): void {
    const prev = chains.get(convKey) ?? Promise.resolve();
    const next = prev
      .then(op)
      .then(() => void deps.refreshSessions())
      .catch((e) => console.warn(warn, e));
    chains.set(convKey, next);
  }

  function append(convKey: string, path: string, data: string): void {
    enqueue(
      convKey,
      () => transcriptIO(deps.homeOf(convKey)).append(path, data),
      "[agent] failed to write the session record",
    );
  }

  function markMetaWritten(convKey: string, written: boolean): void {
    metaWritten.set(convKey, written);
  }

  function persistUserLine(convKey: string, user: TranscriptUserLine): void {
    if (deps.originOf(convKey) === "remote") return;
    const path = deps.pathOf(convKey);
    if (!path) return;
    const firstWrite = !metaWritten.get(convKey);
    if (firstWrite) markMetaWritten(convKey, true);
    const lines = userWriteLines({ user, first: firstWrite, model: deps.modelOf(convKey) });
    append(convKey, path, serializeTranscript(lines));
  }

  function persistTurn(convKey: string, turn: Turn, pathOverride?: string, force = true): void {
    if (deps.originOf(convKey) === "remote") return;
    const path = pathOverride ?? deps.pathOf(convKey);
    if (!path) return;
    if (!force) {
      // Only a finished previous round closes here: a flush on a stream delta
      // with no complete pending batch would cut the current round mid-stream
      // (and fragment one round into several lines).
      const pending = turn.tools.slice(turn.persistedToolCount);
      if (pending.length === 0 || pending.some((t) => t.output === undefined)) return;
    }
    const startTool = turn.persistedToolCount;
    const startThink = turn.persistedThinkLen;
    const tools = turn.tools.slice(startTool);
    const text = turn.text.slice(turn.persistedTextLen);
    const thinking = turn.thinking.slice(startThink);
    const fresh = tools.length > 0 || text.length > 0 || thinking.length > 0 || turn.error;
    if (!fresh) return;
    // The seal(s) that closed with this slice. A flush happens before the next
    // round appends anything, so `turn.thinking.length` is exactly where this
    // round's text ends.
    const thinkingSignature = thinkingSealFor(
      turn.thinkingSeals.slice(turn.persistedSealCount),
      turn.thinking.length,
    );
    turn.persistedToolCount = turn.tools.length;
    turn.persistedTextLen = turn.text.length;
    turn.persistedThinkLen = turn.thinking.length;
    turn.persistedSealCount = turn.thinkingSeals.length;
    const firstWrite = !metaWritten.get(convKey);
    if (firstWrite) markMetaWritten(convKey, true);
    const turnStart = pendingTurnStart.delete(convKey);
    const line = assistantRoundLine({
      at: Date.now(),
      text,
      thinking: thinking || undefined,
      thinkingSignature,
      turnStart,
      // The flushed slice is exactly one thinking block: its own duration goes
      // into the line, so a restored round shows the real "持续了 N 秒".
      thinkSeconds: thinking ? thinkingSecondsAt(turn, startThink) : null,
      turnMs: turn.turnMs,
      tools,
      error: turn.error,
    });
    append(convKey, path, serializeTranscript([line]));
  }

  function persistTurnBoundary(convKey: string): void {
    if (deps.originOf(convKey) === "remote") return;
    pendingTurnStart.add(convKey);
  }

  function persistModelLine(convKey: string, model: SessionModelConfig): void {
    if (deps.originOf(convKey) === "remote") return;
    const path = deps.pathOf(convKey);
    if (!path) return;
    // The metadata line must stay first. A switch before the first message would
    // otherwise create a record holding a single `model` line: the session list
    // shows it as an empty conversation and a restore cannot reopen it. The
    // choice is not lost — `deps.modelOf` feeds it into the first metadata line.
    if (!metaWritten.get(convKey)) return;
    append(convKey, path, serializeTranscript([{ type: "model", at: Date.now(), model }]));
  }

  /**
   * Mark a rewind: the conversation is `keep` lines long, everything appended
   * after it belongs to the branch the user edited away. Queued like every
   * other write, so it lands behind the lines it dismisses.
   */
  function persistRewind(convKey: string, keep: number): void {
    const path = deps.pathOf(convKey);
    if (!path) return;
    append(convKey, path, serializeTranscript([{ type: "rewind", at: Date.now(), keep }]));
  }

  function persistCompact(convKey: string, boundary: CompactBoundary): void {
    if (deps.originOf(convKey) === "remote") return;
    const path = deps.pathOf(convKey);
    if (!path) return;
    append(convKey, path, serializeTranscript([compactLine({ at: Date.now(), ...boundary })]));
  }

  function persistUsageLine(convKey: string, usage: AgentUsage | null, model?: string): void {
    if (deps.originOf(convKey) === "remote") return;
    const path = deps.pathOf(convKey);
    if (!path) return;
    // The metadata line must stay first: usage is only meaningful inside a
    // started session.
    if (!metaWritten.get(convKey)) return;
    append(convKey, path, serializeTranscript([usageLine({ at: Date.now(), usage, model })]));
  }

  return {
    enqueue,
    persistUserLine,
    persistTurn,
    persistTurnBoundary,
    persistModelLine,
    persistRewind,
    persistCompact,
    persistUsageLine,
    markMetaWritten,
  };
}
