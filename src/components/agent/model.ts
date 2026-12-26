/**
 * The panel's in-memory session model.
 *
 * These are the shapes the panel renders and the pure conversions between
 * them and the transcript lines on disk. They live outside the panel so the
 * restore/fork logic can be read (and tested) without the component tree.
 */

import type {
  AgentChatItem,
  AgentDiffRow,
  AgentDiffStats,
  AgentGoal,
  AgentImage,
  AgentTodoItem,
  ModelSelection,
  SavedSessionMeta,
  SessionModelConfig,
  StudyContent,
} from "@/lib/tauri";
import type { SessionNode } from "@/study/sessionTree";
import {
  assistantRoundLine,
  compactLine,
  type TranscriptAssistantLine,
  type TranscriptLine,
} from "@/study/transcript";
import type { AgentUsage, UsageRequest } from "@/study/agentUsage";
import type { SubagentRun } from "@/components/agent/subagents";
import { commandDisplay } from "@/agent/suggest";

export interface ToolRecord {
  id: string;
  name: string;
  input?: unknown;
  output?: string;
  ok?: boolean;
  /** The screenshots the tool returns to the model with the result (a rendered preview for instance); they are only displayed. */
  images?: AgentImage[];
  /** The applied line diff a Write/Edit returned (display only; the transcript card draws it). */
  diff?: AgentDiffRow[];
  /** Exact totals of the applied diff (the rows above are capped). */
  diffStats?: AgentDiffStats;
}

/**
 * One thinking block's seal. `end` is the offset in `Turn.thinking` where the
 * block stopped streaming: the boundary the panel needs to keep two blocks of
 * one round apart, and what the record checks before claiming a signature.
 */
export interface ThinkingSeal {
  end: number;
  signature: string;
}

/**
 * One row of a turn's timeline, in stream order.
 *
 * The thinking and text rows reference ranges of `Turn.thinking` /
 * `Turn.text` instead of copying the text: the transcript flush and the seals
 * both slice those buffers, so a second copy could disagree with them
 * mid-stream.
 */
export type TurnStep =
  | {
      kind: "thinking";
      /** Range in `Turn.thinking` holding this block's text. */
      start: number;
      end: number;
      /** When the block's first delta arrived; null on a restored record (its duration is already sealed). */
      startedAt: number | null;
      /** Seconds the block took; null while the block is still streaming. */
      seconds: number | null;
    }
  | {
      /**
       * A stretch of assistant text at its place in the stream. The model can
       * narrate between two tool batches ("先定位它们的落点"); without a row of
       * its own, every delta landed in one buffer and the whole narration was
       * drawn after the last tool call.
       */
      kind: "text";
      /** Range in `Turn.text` holding this stretch. */
      start: number;
      end: number;
    }
  | { kind: "tool"; id: string };

export interface Turn {
  /** Streaming text buffer for the current assistant reply. */
  text: string;
  /** The streamed thinking process. Displayed in the panel and replayed into the model history (the MiniMax contract requires the thinking blocks back each round). */
  thinking: string;
  /** Seals of the thinking blocks closed so far, in stream order. */
  thinkingSeals: ThinkingSeal[];
  /**
   * The turn's timeline in arrival order: thinking blocks, text stretches and
   * tool calls interleaved the way the provider streamed them (round one's
   * thinking, its narration, its tool calls, round two's …). A restored record
   * rebuilds them from its per-round lines. Single writer: the panel's event
   * handler.
   */
  steps: TurnStep[];
  /** When the first event of the turn arrived (the "已工作 N 秒" duration starts here). */
  startedAt: number | null;
  /** The wall-clock duration of the whole turn, frozen when it ends. */
  turnMs: number | null;
  tools: ToolRecord[];
  /**
   * Why the turn ended, as the backend reported it (`aborted` when the user
   * pressed stop). Only the live turn carries it: a restored record has no
   * such marker, and the row reads its stored error instead.
   */
  stopReason: string | null;
  error?: string;
  // --- incremental transcript markers (single writer: the panel) ---
  /** How much of `text` is already on disk; the next flush writes the tail. */
  persistedTextLen: number;
  /** How much of `thinking` is already on disk. */
  persistedThinkLen: number;
  /** How many of `thinkingSeals` are already on disk. */
  persistedSealCount: number;
  /** How many of `tools` are already on disk (rounds flush in tool order). */
  persistedToolCount: number;
}

/**
 * The signature a record line may claim for the thinking text ending at
 * `end`. A record stores a round's thinking as ONE block, so a signature is
 * only honest when exactly one seal closes exactly there: with two
 * interleaved blocks (or a text still streaming) the seal covers only part of
 * the text, and replaying it would send the provider a seal that does not
 * match. MiniMax accepts the empty signature; a false one is the risk.
 */
export function thinkingSealFor(seals: ThinkingSeal[], end: number): string | undefined {
  if (seals.length !== 1) return undefined;
  return seals[0].signature && seals[0].end === end ? seals[0].signature : undefined;
}

/** An empty turn. `startedAt` starts the "已工作 N 秒" clock. */
export function newTurn(startedAt: number | null): Turn {
  return {
    text: "",
    thinking: "",
    thinkingSeals: [],
    steps: [],
    startedAt,
    turnMs: null,
    tools: [],
    stopReason: null,
    persistedTextLen: 0,
    persistedThinkLen: 0,
    persistedSealCount: 0,
    persistedToolCount: 0,
  };
}

/** A turn that carries only an error (the backend produced nothing before failing). */
export function errorTurn(message: string): Turn {
  return { ...newTurn(null), error: message };
}

/**
 * Appends a thinking delta: it extends the open block, or opens a new one when
 * the previous block is closed or a tool call ran in between. The open block is
 * the only one whose range may grow, so the last row is the only row that can
 * be the model's live thought.
 */
export function appendThinking(turn: Turn, text: string, at: number): void {
  const last = turn.steps[turn.steps.length - 1];
  const start = turn.thinking.length;
  turn.thinking += text;
  if (last && last.kind === "thinking" && last.seconds === null) {
    last.end = turn.thinking.length;
    return;
  }
  turn.steps.push({
    kind: "thinking",
    start,
    end: turn.thinking.length,
    startedAt: at,
    seconds: null,
  });
}

/**
 * Appends a text delta: it extends the trailing text row, or opens a new one
 * when a thinking block or a tool call ran in between (the delta belongs to
 * the next provider round then).
 */
export function appendText(turn: Turn, text: string): void {
  if (!text) return;
  const start = turn.text.length;
  turn.text += text;
  const last = turn.steps[turn.steps.length - 1];
  if (last && last.kind === "text") {
    last.end = turn.text.length;
    return;
  }
  turn.steps.push({ kind: "text", start, end: turn.text.length });
}

/**
 * Closes the open thinking block and freezes its duration: a seal, the first
 * text delta (the model moved on to writing), a tool call, or the turn's end.
 * Closing is idempotent so every one of those events can call it.
 */
export function closeThinking(turn: Turn, at: number): void {
  const last = turn.steps[turn.steps.length - 1];
  if (!last || last.kind !== "thinking" || last.seconds !== null) return;
  const startedAt = last.startedAt ?? at;
  last.seconds = Math.max(1, Math.round((at - startedAt) / 1000));
}

/** A tool call takes its place in the timeline; it closes the thinking block before it. */
export function pushToolStep(turn: Turn, id: string, at: number): void {
  closeThinking(turn, at);
  turn.steps.push({ kind: "tool", id });
}

/**
 * One rendered block of a turn: a collapsible work run (thinking and tool
 * calls, in stream order), or an assistant text message drawn outside it.
 *
 * Visibility is decided by kind, never by position: every text stretch is its
 * own visible message and only thinking/tool rows fold. Inferring the answer
 * as "the turn's last text" broke whenever the model wrote prose and then
 * continued in the same turn (a housekeeping TodoWrite call, a Stop hook, the
 * todo gate, a background wake): the answer was reclassified as narration and
 * disappeared into the collapsed work section, leaving only the trailing note.
 */
export type TurnBlock =
  | {
      kind: "work";
      /** Index of the first step in `Turn.steps`, scoping step disclosure keys. */
      start: number;
      steps: TurnStep[];
    }
  | { kind: "text"; start: number; end: number };

/** Split the turn into its work runs and the visible text messages between them. */
export function turnBlocks(turn: Turn): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  let work: Extract<TurnBlock, { kind: "work" }> | null = null;
  for (let i = 0; i < turn.steps.length; i++) {
    const step = turn.steps[i];
    if (!step) continue;
    if (step.kind === "text") {
      work = null;
      blocks.push({ kind: "text", start: step.start, end: step.end });
      continue;
    }
    if (!work) {
      work = { kind: "work", start: i, steps: [] };
      blocks.push(work);
    }
    work.steps.push(step);
  }
  return blocks;
}

/** The turn's last assistant text slice (`""` when the model wrote no prose). */
export function lastText(turn: Turn): string {
  for (let i = turn.steps.length - 1; i >= 0; i--) {
    const step = turn.steps[i];
    if (step?.kind === "text") return turn.text.slice(step.start, step.end);
  }
  return "";
}

/**
 * The duration of the thinking block that starts at `start` — the block a
 * transcript flush is about to write (the flush slices `thinking` from the
 * previous write's end, and a block never spans two rounds).
 */
export function thinkingSecondsAt(turn: Turn, start: number): number | null {
  for (const step of turn.steps) {
    if (step.kind === "thinking" && step.start === start) return step.seconds;
  }
  return null;
}

export interface ChatEntry {
  role: "user" | "assistant" | "notice" | "compact";
  text: string;
  /** The timestamp written into the session record. */
  at: number;
  /**
   * A backend-state notice owned by this id: a later event with the same id
   * replaces or removes the row instead of stacking another one. Display-only
   * like every notice; never recorded.
   */
  noticeId?: string;
  /** The screenshots and images attached to a user message (display only; on the model side the backend session history is the truth). */
  images?: AgentImage[];
  turn?: Turn;
  /**
   * True while this entry is the live streaming draft of its turn. The stream
   * reducer is the single writer: it sets the flag on every draft write and
   * clears it when the turn is committed. The transcript keys its streaming
   * state on this flag instead of the entry's position, so a notice appended
   * after the draft (a background task or subagent finishing) can never make
   * the running turn look settled. Never recorded; restored and forked
   * entries are never live.
   */
  draft?: boolean;
  /**
   * Set on a `compact` entry: the history lengths around the compaction and
   * who asked for it. The entry's `text` is the summary the model continued
   * from; the row shows it on demand.
   */
  compact?: {
    auto: boolean;
    before: number;
    after: number;
    /**
     * The replacement history the backend installed (summary message, kept
     * round, restored context). A fork prefix writes it into the record, so
     * the new session continues from the compact form too.
     */
    history?: AgentChatItem[];
  };
  /**
   * The number of entries of the backend session history "up to and including
   * this one". user = the previous one + 1; assistant = the authoritative
   * count the backend reports with the turn_end / error events (see
   * agentFork.ts). null = still unknown (it errored and no count could be
   * obtained).
   */
  items: number | null;
}

/**
 * The facts one compaction carries: the history shrunk from `before` to
 * `after` items because the older rounds became `summary`. The row draws the
 * counts and shows the summary on demand; the record appends the same fields
 * as one line.
 */
export interface CompactBoundary {
  auto: boolean;
  before: number;
  after: number;
  summary: string;
  /**
   * The replacement history (`compact_end.history`). The record line carries
   * it so a restart continues from the summary instead of replaying the
   * transcript that overflowed.
   */
  history?: AgentChatItem[];
}

/** One session inside the panel: the main session, or an auxiliary session forked from some message. */
export interface Conv {
  key: string;
  sessionId: string | null;
  entries: ChatEntry[];
  label: string;
  /** The session this one was forked from; null for the main session. */
  parent: string | null;
  /** The summary of an auxiliary session (the first line of the source message). */
  basedOn: string;
  /**
   * The number of copied prefix entries at the time of the fork:
   * `entries[forkAt]` is the first message that belongs to this session
   * itself. The title has to use it, the question of the parent session
   * must not stand in for it.
   */
  forkAt: number;
  /** Where the title comes from: llm = the model generated it (it is not generated again after a restart). */
  titleSource: "llm" | "first-message";
  /**
   * Opened as a fresh session (no record on disk yet). Its composer draft
   * lives in the scope's shared "new" slot until the first message creates
   * the record, so switching away and pressing "+" again brings it back
   * (see agentDrafts).
   */
  fresh?: boolean;
  /**
   * A session level error (start failed / send failed). It is displayed
   * persistently at the top of the conversation (following ZCode's
   * ChatErrorBanner) until the user retries or closes it, instead of only a
   * toast that disappears after a few seconds: most of the "sending got no
   * answer" cases the user sees are exactly such failures swallowed by a
   * toast.
   */
  error?: string;
  /** Where the error came from, it decides what the "retry" button does. */
  errorKind?: "start" | "send";
  /** The todo tool's latest list (rendered above the composer; transient). */
  todos: AgentTodoItem[];
  /** The session goal (backend state; null = none). Persisted by the backend. */
  goal: AgentGoal | null;
  /** The MCP connection failures the backend reported at startup (an empty array = everything is fine). */
  mcpErrors: string[];
  /**
   * The session record file (`<material dir>/sessions/<id>.jsonl`). null =
   * there is no id yet (just started / the start failed) or the browser
   * cannot write to disk.
   */
  transcriptPath: string | null;
  /** The session id in the file name (the history drawer highlights the current entry with it). */
  sessionFileId: string | null;
  /**
   * Who writes this record. Local sessions are written by the frontend; after
   * the phone takes over (`origin_changed`) the backend recorder owns the file
   * and every frontend write must stop.
   */
  origin?: "local" | "remote";
  /** The transcript lives in the agent home (`~/.bnote`) instead of the vault (coding sessions). */
  transcriptHome?: boolean;
  /** The model config snapshot of this session at the moment it started: later setting changes do not affect it, and the restore continues with it. */
  model: SessionModelConfig | null;
  /**
   * The catalog selection this session runs on. It is the picker's single
   * source: switching the model mid-session replaces it (and `model` with the
   * new snapshot), and a not-yet-started session carries the choice the next
   * start uses.
   */
  selection?: ModelSelection | null;
  /** The token usage of the last model request (the context usage = input + output). */
  usage: AgentUsage | null;
  /**
   * Every model request of the session that reported usage, in request order
   * (the per-request cache list). Live events append; a restore rebuilds it
   * from the record's usage lines.
   */
  usageRequests?: UsageRequest[];
  /**
   * Live decode speed of the request streaming now (tokens/second), written by
   * the panel's raw-event meter at most every 500 ms. The request's `usage`
   * clears it: from then on the exact measured figure is the one shown.
   */
  liveSpeed?: number;
  /**
   * The compaction that is running right now (null = none). `auto` decides the
   * strip's copy: the threshold/overflow asked for it, or the user typed
   * /compact. Set by `compact_start`, always cleared by `compact_end`,
   * `compact_failed`, or a terminal turn event.
   */
  compacting: { auto: boolean } | null;
  /**
   * Subagent runs this conversation dispatched (oldest first), for the
   * overview strip. Absent = none: a restored session does not replay the
   * agents of a past run (their transcripts stay on disk under
   * `<session>/subagents/`).
   */
  agents?: SubagentRun[];
  /**
   * Set on a conv that *is* a subagent's live transcript: the run it belongs
   * to. Its `sessionId` is the child session id, so the child's own events
   * route here through the regular session lookup.
   */
  agent?: SubagentRun;
}

/** Identity of the material a session is pinned to (url re-open = same key). */
export function studyContentKey(content: StudyContent | null): string {
  if (!content) return "none";
  if (content.kind === "pdf") return `pdf:${content.path}`;
  return `url:${content.url}`;
}

/** A list entry turned into the node used to resolve the family (missing fields mean the main session / an empty prefix). */
export function toSessionNode(meta: SavedSessionMeta): SessionNode {
  return {
    id: meta.id,
    title: meta.title,
    parent: meta.parent ?? null,
    basedOn: meta.basedOn ?? "",
    forkAt: meta.forkAt ?? 0,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export function findConvBySession(convs: Conv[], sessionId: string): Conv | undefined {
  return convs.find((c) => c.sessionId === sessionId);
}

let convSeq = 0;
export function nextConvKey(): string {
  convSeq += 1;
  return `c${convSeq}`;
}

/** A record line as a UI message. */
function userEntry(line: Extract<TranscriptLine, { type: "user" }>): ChatEntry {
  return {
    role: "user",
    text: commandDisplay(line.text),
    at: line.at,
    items: null,
    images: line.images,
  };
}

/** A compaction boundary as a UI row: the summary it carries is shown on demand. */
function compactEntry(line: Extract<TranscriptLine, { type: "compact" }>): ChatEntry {
  return {
    role: "compact",
    text: line.summary,
    at: line.at,
    items: null,
    compact: {
      auto: line.auto,
      before: line.before,
      after: line.after,
      history: line.history,
    },
  };
}

/**
 * One stored provider round appended to the turn it belongs to.
 *
 * The record stores one line per round (see `assistantRoundLines`), thinking →
 * text → tool calls — the order the backend assembles the blocks in, so the
 * restored rows need no other ordering source. The thinking seal covers the
 * stored block: the writer emits one block per line.
 */
function appendStoredRound(turn: Turn, line: TranscriptAssistantLine): void {
  const thinking = line.thinking ?? "";
  if (thinking) {
    const start = turn.thinking.length;
    turn.thinking += thinking;
    const end = turn.thinking.length;
    turn.steps.push({
      kind: "thinking",
      start,
      end,
      startedAt: null,
      seconds: line.thinkSeconds ?? null,
    });
    if (line.thinkingSignature) turn.thinkingSeals.push({ end, signature: line.thinkingSignature });
  }
  if (line.text) {
    const start = turn.text.length;
    turn.text += line.text;
    turn.steps.push({ kind: "text", start, end: turn.text.length });
  }
  for (const tool of line.tools ?? []) {
    turn.tools.push(tool);
    turn.steps.push({ kind: "tool", id: tool.id });
  }
  // The turn's duration and error are written on its last line only.
  if (line.turnMs != null) turn.turnMs = line.turnMs;
  if (line.error) turn.error = line.error;
  // A restored turn never streams again: its record is complete on disk, so
  // every marker (not just the ones this line added) already matches the disk.
  turn.persistedTextLen = turn.text.length;
  turn.persistedThinkLen = turn.thinking.length;
  turn.persistedSealCount = turn.thinkingSeals.length;
  turn.persistedToolCount = turn.tools.length;
}

/** One record line as a single-round entry (the per-round contract of a line). */
export function entryFromLine(line: TranscriptLine): ChatEntry {
  if (line.type === "user") return userEntry(line);
  if (line.type === "compact") return compactEntry(line);
  const turn = newTurn(null);
  appendStoredRound(turn, line);
  return { role: "assistant", text: turn.text, at: line.at, items: null, turn };
}

/**
 * A session record → the transcript's entries: one entry per user line and
 * **one entry per turn** for the assistant.
 *
 * The record's unit is the provider round (one line per round, the replay
 * unit); the transcript's unit is the turn. Mapping lines 1:1 to entries drew
 * one work section per round, and every round but the last ends on work with no
 * answer outside, so `openWhenSettled` kept each section open: a restored turn
 * never collapsed to "已工作" the way the live one did (2026-11-24). The turn's
 * `at` is its first line's (the clock the live turn starts on), its duration and
 * error come from the last line. Writing the entry back re-splits it into the
 * same rounds; the line clock is the only value that normalizes.
 */
export function entriesFromLines(lines: readonly TranscriptLine[]): ChatEntry[] {
  const entries: ChatEntry[] = [];
  let turn: Turn | null = null;
  let at = 0;
  const flushTurn = (): void => {
    if (!turn) return;
    entries.push({ role: "assistant", text: turn.text, at, items: null, turn });
    turn = null;
  };
  for (const line of lines) {
    if (line.type !== "assistant") {
      flushTurn();
      entries.push(line.type === "compact" ? compactEntry(line) : userEntry(line));
      continue;
    }
    // A line that opens a turn is never a round of the previous turn: a wake
    // turn has no user line, and merging it folded the previous turn's answer.
    if (line.turnStart) flushTurn();
    if (!turn) {
      turn = newTurn(null);
      at = line.at;
    }
    appendStoredRound(turn, line);
  }
  flushTurn();
  return entries;
}

/** The seal that closed the thinking block ending at `end`: a per-round line claims only its own block's signature. */
function sealAt(seals: ThinkingSeal[], end: number): string | undefined {
  const seal = seals.find((s) => s.end === end);
  return seal?.signature ? seal.signature : undefined;
}

/** The steps of one assistant entry grouped into its provider rounds: [thinking?][text?][tools…] each. */
interface StoredRound {
  thinking: string | null;
  thinkingEnd: number;
  seconds: number | null;
  text: string | null;
  tools: ToolRecord[];
}

/**
 * One assistant entry → its record lines, one per provider round.
 *
 * The timeline's rows say where a round ended: a thinking or text row after a
 * round's tool calls opens the next line. Merging every round into one line
 * (the old shape) dropped where the narration sat — a fork restored from such
 * a line drew every text stretch above the tools — and rebuilt the model
 * history as one oversized assistant message instead of the streamed rounds.
 */
function assistantRoundLines(entry: ChatEntry): TranscriptAssistantLine[] {
  const turn = entry.turn;
  if (!turn) return [{ type: "assistant", at: entry.at, text: entry.text, tools: [] }];
  if (turn.steps.length === 0) {
    // A turn that never streamed a block (an error before any output): one
    // line carrying what little it has.
    return [
      assistantRoundLine({
        at: entry.at,
        text: turn.text,
        thinking: turn.thinking || undefined,
        turnMs: turn.turnMs,
        tools: turn.tools,
        error: turn.error,
      }),
    ];
  }

  const rounds: StoredRound[] = [];
  const takeRound = (): StoredRound => {
    const fresh: StoredRound = {
      thinking: null,
      thinkingEnd: -1,
      seconds: null,
      text: null,
      tools: [],
    };
    rounds.push(fresh);
    return fresh;
  };
  let round: StoredRound | null = null;
  for (const step of turn.steps) {
    if (step.kind === "thinking") {
      // A round opens with its thinking; anything already here is a finished one.
      if (round && (round.thinking !== null || round.text !== null || round.tools.length > 0)) {
        round = null;
      }
      round ??= takeRound();
      round.thinking = turn.thinking.slice(step.start, step.end);
      round.thinkingEnd = step.end;
      round.seconds = step.seconds;
    } else if (step.kind === "text") {
      // The narration belongs to the round it follows; after tool calls it is
      // the next round's text.
      if (round && (round.text !== null || round.tools.length > 0)) round = null;
      round ??= takeRound();
      round.text = turn.text.slice(step.start, step.end);
    } else {
      const tool = turn.tools.find((t) => t.id === step.id);
      if (tool) {
        round ??= takeRound();
        round.tools.push(tool);
      }
    }
  }

  return rounds.map((r, i) => {
    const last = i === rounds.length - 1;
    return assistantRoundLine({
      at: entry.at,
      text: r.text ?? "",
      thinking: r.thinking ?? undefined,
      ...(r.thinking !== null ? { thinkSeconds: r.seconds } : {}),
      thinkingSignature:
        r.thinking !== null ? sealAt(turn.thinkingSeals, r.thinkingEnd) : undefined,
      // The turn's duration and error belong to the turn, not to every line.
      turnMs: last ? turn.turnMs : null,
      tools: r.tools,
      error: last ? turn.error : undefined,
    });
  });
}

/** UI messages turned into session record lines (when forking, the prefix of the parent session is written into the new file). */
export function entriesToLines(entries: ChatEntry[]): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  let previous: "assistant" | "other" = "other";
  for (const entry of entries) {
    // Notice entries are display-only status lines, never transcript content.
    if (entry.role === "notice") continue;
    if (entry.role === "compact") {
      const info = entry.compact ?? { auto: false, before: 0, after: 0 };
      lines.push(compactLine({ at: entry.at, ...info, summary: entry.text }));
      previous = "other";
      continue;
    }
    if (entry.role === "user") {
      lines.push({ type: "user", at: entry.at, text: entry.text, images: entry.images });
      previous = "other";
      continue;
    }
    // Two assistant entries back to back are two turns (a wake turn does not
    // write a user line): mark the first round so a restore does not merge
    // them into one turn and fold the earlier answer.
    const roundLines = assistantRoundLines(entry);
    if (previous === "assistant" && roundLines[0]) {
      roundLines[0] = { ...roundLines[0], turnStart: true };
    }
    lines.push(...roundLines);
    previous = "assistant";
  }
  return lines;
}

/** A model item copied deep enough that a fork prefix and its source never share mutable arrays. */
function cloneChatItem(item: AgentChatItem): AgentChatItem {
  return {
    type: "message",
    role: item.role,
    content: item.content.map((block) =>
      block.type === "tool_result" && (block.images || block.diff || block.diffStats)
        ? {
            ...block,
            ...(block.images ? { images: block.images.map((img) => ({ ...img })) } : {}),
            ...(block.diff ? { diff: block.diff.map((row) => ({ ...row })) } : {}),
            ...(block.diffStats ? { diffStats: { ...block.diffStats } } : {}),
          }
        : { ...block },
    ),
  };
}

export function cloneEntry(e: ChatEntry): ChatEntry {
  // A copy is never a live draft: the source may have been captured while
  // streaming, and a forked/restored entry must render as settled.
  const { draft: _draft, ...rest } = e;
  return {
    ...rest,
    images: e.images?.map((img) => ({ ...img })),
    compact: e.compact
      ? { ...e.compact, history: e.compact.history?.map(cloneChatItem) }
      : undefined,
    turn: e.turn
      ? {
          ...e.turn,
          tools: e.turn.tools.map((t) => ({
            ...t,
            ...(t.diff ? { diff: t.diff.map((row) => ({ ...row })) } : {}),
            ...(t.diffStats ? { diffStats: { ...t.diffStats } } : {}),
          })),
          thinkingSeals: e.turn.thinkingSeals.map((s) => ({ ...s })),
          steps: e.turn.steps.map((s) => ({ ...s })),
        }
      : undefined,
  };
}

/** The time in the history session list: today shows hours and minutes, older entries show month and day. */
export function formatSessionTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** The summary line: the last line of non-empty text (the same logic as ZCode's resolveReasoningStreamingSummary). */
export function thinkingSummaryLine(thinking: string): string {
  const lines = thinking.replace(/\r\n?/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const text = lines[i]?.trim() ?? "";
    if (text) return text;
  }
  return "";
}
