import type {
  AgentChatItem,
  AgentContentBlock,
  AgentDiffRow,
  AgentDiffStats,
  SessionModelConfig,
} from "@/lib/tauri";
import type { AgentImage } from "./agentImages";
import type { AgentUsage, UsageRequest } from "./agentUsage";

export type { SessionModelConfig } from "@/lib/tauri";

/**
 * Agent session transcripts: one JSONL file per session (following Claude
 * Code's transcript shape: `<session>.jsonl` with one message per line),
 * stored in the material's `sessions/` directory.
 *
 * Each line is one user message, or **one assistant round** (one provider
 * message: thinking + text + that round's tool calls with their outputs) —
 * Claude Code's one-message-per-line shape. A round is appended as soon as its
 * outputs are complete, so the file grows while the turn streams and a turn
 * that never terminates still leaves a readable record. The first line of the
 * file is the metadata line (title + model config snapshot, see
 * `TranscriptMetaLine`). Timestamps use `at`; the session title comes from the
 * metadata line and the ordering is derived from the mtime, so no extra index
 * is needed.
 *
 * The line structure is for display; the model-side history is rebuilt by
 * `historyFromTranscript`, which replays a round's tool calls in the same
 * shape the backend sends (tool_use in the assistant message, tool_result in
 * the user message after it), so a restored session matches the real history.
 */
export interface StoredTool {
  id: string;
  name: string;
  input?: unknown;
  output?: string;
  ok?: boolean;
  /** The applied diff of a Write/Edit (display only, never replayed to the model). */
  diff?: AgentDiffRow[];
  /** Exact added/removed totals of the applied diff (the rows are capped). */
  diffStats?: AgentDiffStats;
}

export interface TranscriptUserLine {
  type: "user";
  at: number;
  text: string;
  images?: AgentImage[];
}

export interface TranscriptAssistantLine {
  type: "assistant";
  at: number;
  text: string;
  thinking?: string;
  /** The thinking block's integrity seal, replayed with it on restore (MiniMax contract). */
  thinkingSignature?: string;
  thinkSeconds?: number | null;
  /** Wall-clock duration of the whole turn in ms (display: the "已工作 N 秒" summary). */
  turnMs?: number | null;
  tools?: StoredTool[];
  error?: string;
  /**
   * This line opens a new turn (the first round of a turn that no user line
   * opened, such as a wake turn). Display-only: history replay ignores it; the
   * transcript restore uses it so a wake turn never merges into the turn above.
   */
  turnStart?: boolean;
}

export type TranscriptLine = TranscriptUserLine | TranscriptAssistantLine | TranscriptCompactLine;

/**
 * A compaction boundary: the model's history was replaced by a summary (and
 * the newest round), so the older messages above it are what the model no
 * longer carries verbatim.
 *
 * It survives restarts for two reasons: the reader can see where the context
 * was cut and read the summary that replaced it (Claude Code's "Conversation
 * compacted" line, grok's "earlier context (summarized)" section), and the
 * restore starts its rebuild from this line's `history` — the lines above it
 * are the transcript the summary replaced.
 */
export interface TranscriptCompactLine {
  type: "compact";
  at: number;
  /** The threshold / overflow asked for it, instead of the user's /compact. */
  auto: boolean;
  /** History items before and after (the summary + the retained round). */
  before: number;
  after: number;
  summary: string;
  /**
   * The replacement history the backend installed: the summary message, the
   * retained round and the restored context. A restore takes the newest
   * compact line's history as its base — replaying the earlier lines would feed
   * the model the transcript that overflowed. Lines written before this field
   * existed rebuild the summary message from `summary` instead.
   */
  history?: AgentChatItem[];
}

/**
 * Session-level metadata (model config snapshot + title), stored as the
 * **first line** of the transcript file.
 *
 * Once a session has started it runs to the end with the model config that
 * was saved at that moment: changing a setting later (even just the context
 * length) does not swap the model out from under it — on restore the session
 * continues with its own snapshot.
 *
 * Being a line of its own has a second purpose: the first user message may
 * carry several MB of base64 screenshots and the list side only reads a small
 * window at the head of the file; the metadata line is tiny and always read
 * completely, so the title no longer depends on that huge message line.
 */
export interface TranscriptMetaLine {
  type: "meta";
  at: number;
  /** The first user message (single line, truncated); empty when there is none, the display side falls back. */
  title?: string;
  model?: SessionModelConfig;
  /**
   * The transcript file id of the session this one was forked from (the main
   * session has no such field). The restart restore relies on it to hang the
   * auxiliary session back under the main one — a convKey kept only in memory
   * does not survive a restart.
   */
  parent?: string;
  /** A summary of the source message of an auxiliary session (the auxiliary bar in the header and the second line of the switcher list). */
  basedOn?: string;
  /**
   * The number of entries copied over when forking: `entries[forkAt]` is the
   * first message this session owns (generating its own title has to start
   * there, the parent's question must not stand in for it).
   */
  forkAt?: number;
  /** Where the title comes from: llm = the model generated one; by default the first message, truncated (old records do the same). */
  titleSource?: "llm" | "first-message";
}

/**
 * A model switch inside a session: the model the following rounds run on.
 *
 * Appended rather than rewritten into the metadata line, so the record stays
 * append-only; the restore reads the last one, so a session continues on the
 * model it ended on instead of the one it started with.
 */
export interface TranscriptModelLine {
  type: "model";
  at: number;
  model: SessionModelConfig;
}

/**
 * The context usage of the last completed request: appended after each usage
 * event so switching sessions (or a restart) shows the session's own
 * occupancy instead of "本轮回复后显示". `usage: null` marks a compaction that
 * invalidated the previous figure. A marker, never part of the display lines
 * or the rebuilt model history.
 */
export interface TranscriptUsageLine {
  type: "usage";
  at: number;
  usage: AgentUsage | null;
  /**
   * The wire model that served this request. Optional: records written before
   * the per-request cache list lack it, and readers fall back to the model the
   * session was on at that point (the `model` lines / metadata carry it).
   */
  model?: string;
}

/**
 * A conversation rewind: "edit and resend" dropped the last user message and
 * everything it produced.
 *
 * Appended, not rewritten: the record stays append-only, and every reader
 * (restore, title, fork) applies the markers it meets. `keep` counts the
 * conversation lines before the dropped branch, so a marker stays valid no
 * matter what was written after it; a later marker supersedes the earlier
 * ones by simply applying on top.
 */
export interface TranscriptRewindLine {
  type: "rewind";
  at: number;
  /**
   * How many display lines the prefix has (user, assistant and compact lines;
   * the metadata / model / rewind markers are excluded). The parser counts the
   * same set, so a compact boundary above the cut survives it.
   */
  keep: number;
}

/** A line that can appear in a session transcript (the metadata, model, rewind and usage lines do not take part in the conversation rebuild). */
export type TranscriptRecord =
  | TranscriptLine
  | TranscriptMetaLine
  | TranscriptModelLine
  | TranscriptRewindLine
  | TranscriptUsageLine;

function isImage(value: unknown): value is AgentImage {
  if (!value || typeof value !== "object") return false;
  const img = value as Partial<AgentImage>;
  return typeof img.mediaType === "string" && typeof img.data === "string";
}

function isDiffRow(value: unknown): value is AgentDiffRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<AgentDiffRow>;
  return (
    (row.kind === "context" || row.kind === "add" || row.kind === "remove") &&
    (row.oldLine === null || typeof row.oldLine === "number") &&
    (row.newLine === null || typeof row.newLine === "number") &&
    typeof row.text === "string"
  );
}

function isDiffStats(value: unknown): value is AgentDiffStats {
  if (!value || typeof value !== "object") return false;
  const stats = value as Partial<AgentDiffStats>;
  return (
    Number.isInteger(stats.added) &&
    (stats.added ?? 0) >= 0 &&
    Number.isInteger(stats.removed) &&
    (stats.removed ?? 0) >= 0
  );
}

function tools(value: unknown): StoredTool[] {
  if (!Array.isArray(value)) return [];
  const out: StoredTool[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const t = item as Partial<StoredTool>;
    if (typeof t.id !== "string" || typeof t.name !== "string") continue;
    const diff = Array.isArray(t.diff) ? t.diff.filter(isDiffRow) : [];
    out.push({
      id: t.id,
      name: t.name,
      input: t.input,
      output: typeof t.output === "string" ? t.output : undefined,
      ok: typeof t.ok === "boolean" ? t.ok : undefined,
      ...(diff.length > 0 ? { diff } : {}),
      ...(isDiffStats(t.diffStats) ? { diffStats: t.diffStats } : {}),
    });
  }
  return out;
}

/** One line of JSON plus a newline; the caller passes them in batches to `appendFile`, appending several lines at once is safe. */
export function serializeTranscript(lines: TranscriptRecord[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n") + (lines.length > 0 ? "\n" : "");
}

function isModelConfig(value: unknown): value is SessionModelConfig {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SessionModelConfig>;
  return (
    typeof v.provider === "string" &&
    typeof v.model === "string" &&
    typeof v.baseUrl === "string" &&
    typeof v.maxTokens === "number" &&
    typeof v.contextWindow === "number"
  );
}

function parseUsage(value: unknown): AgentUsage | null {
  if (!value || typeof value !== "object") return null;
  const u = value as Partial<AgentUsage>;
  const numbers = [
    u.input,
    u.output,
    u.cacheRead,
    u.sessionInput,
    u.sessionCacheRead,
    u.sessionRequests,
  ];
  if (numbers.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
  return {
    input: u.input as number,
    output: u.output as number,
    cacheRead: u.cacheRead as number,
    sessionInput: u.sessionInput as number,
    sessionCacheRead: u.sessionCacheRead as number,
    sessionRequests: u.sessionRequests as number,
    decodeMs: typeof u.decodeMs === "number" && Number.isFinite(u.decodeMs) ? u.decodeMs : null,
  };
}

/** The line that records the latest request's context usage (or clears it after a compaction). */
export function usageLine(input: {
  at: number;
  usage: AgentUsage | null;
  model?: string;
}): TranscriptUsageLine {
  return {
    type: "usage",
    at: input.at,
    usage: input.usage,
    ...(input.model ? { model: input.model } : {}),
  };
}

/**
 * The newest usage marker of a raw record; the last one wins (a compaction
 * writes `null` to clear the stale pre-compaction figure). A restored session
 * uses it to show its own context occupancy right after switching to it.
 */
export function sessionUsageFromRaw(raw: string | null): AgentUsage | null {
  if (!raw) return null;
  let latest: AgentUsage | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const v = parsed as Record<string, unknown>;
    if (v.type !== "usage") continue;
    latest = v.usage === null ? null : parseUsage(v.usage);
  }
  return latest;
}

/**
 * Every request's usage in record order (the per-request cache list). Each
 * appended `usage` line is one request; a null marker (compaction) clears the
 * latest figure, not the history. The model is the line's own when written by
 * this version, otherwise the model in force at that point of the record.
 */
export function usageRequestsFromRaw(raw: string | null): UsageRequest[] {
  if (!raw) return [];
  const requests: UsageRequest[] = [];
  let metaModel = "";
  let currentModel = "";
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const v = parsed as Record<string, unknown>;
    if (v.type === "meta") {
      if (isModelConfig(v.model)) metaModel = v.model.model;
      continue;
    }
    if (v.type === "model") {
      if (isModelConfig(v.model)) currentModel = v.model.model;
      continue;
    }
    if (v.type !== "usage") continue;
    const usage = v.usage === null ? null : parseUsage(v.usage);
    if (!usage) continue;
    const model =
      typeof v.model === "string" && v.model ? v.model : currentModel || metaModel || "";
    requests.push({
      at: typeof v.at === "number" && Number.isFinite(v.at) ? v.at : 0,
      model,
      input: usage.input,
      cacheRead: usage.cacheRead,
    });
  }
  return requests;
}

/**
 * Read the session metadata out of the raw transcript (the first meta line).
 *
 * The meta line is written when the session is created and deliberately sits
 * first: it is small, so the list side gets it completely even though it only
 * reads the head of the file; neither the title nor the model config depends
 * on the later user message that may carry a large image.
 */
export function sessionMetaFromRaw(raw: string | null): TranscriptMetaLine | null {
  if (!raw) return null;
  let meta: TranscriptMetaLine | null = null;
  // The last model line wins: a session switched mid-way continues on the
  // model it ended on, not on the one its metadata line started with.
  let latestModel: SessionModelConfig | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const v = parsed as Record<string, unknown>;
    if (v.type === "model") {
      if (isModelConfig(v.model)) latestModel = v.model;
      continue;
    }
    if (v.type !== "meta" || meta) continue;
    meta = {
      type: "meta",
      at: typeof v.at === "number" && Number.isFinite(v.at) ? v.at : 0,
      title: typeof v.title === "string" && v.title.trim() ? v.title : undefined,
      model: isModelConfig(v.model) ? v.model : undefined,
      parent: typeof v.parent === "string" && v.parent ? v.parent : undefined,
      basedOn: typeof v.basedOn === "string" && v.basedOn ? v.basedOn : undefined,
      forkAt:
        typeof v.forkAt === "number" && Number.isInteger(v.forkAt) && v.forkAt >= 0
          ? v.forkAt
          : undefined,
      titleSource:
        v.titleSource === "llm" || v.titleSource === "first-message" ? v.titleSource : undefined,
    };
  }
  if (meta && latestModel) meta.model = latestModel;
  return meta;
}

/** meta line: the title comes from the first user message (the same rule as the list side), the model config is given by the caller. */
export function buildSessionMeta(input: {
  at: number;
  title: string;
  model: SessionModelConfig | null;
  /** Fork: the file id of the source session (not passed for the main session). */
  parent?: string | null;
  basedOn?: string;
  forkAt?: number;
}): TranscriptMetaLine {
  const meta: TranscriptMetaLine = { type: "meta", at: input.at, title: input.title };
  if (input.model) meta.model = input.model;
  if (input.parent) meta.parent = input.parent;
  if (input.basedOn) meta.basedOn = input.basedOn;
  if (input.forkAt) meta.forkAt = input.forkAt;
  return meta;
}

/**
 * The lines a user message writes to the transcript: appended the moment the
 * backend accepted the send (Claude Code persists the prompt before the loop,
 * so a crash mid-turn still leaves the record openable). The first write of
 * the session puts the metadata line in front — it has to be the first line of
 * the file, the list side only reads the head of the file.
 */
export function userWriteLines(input: {
  user: TranscriptUserLine;
  /** Whether this is the session's first write (no metadata line yet). */
  first: boolean;
  model: SessionModelConfig | null;
}): TranscriptRecord[] {
  if (!input.first) return [input.user];
  const meta = buildSessionMeta({
    at: input.user.at,
    title: transcriptTitle(input.user.text),
    model: input.model,
  });
  return [meta, input.user];
}

/**
 * The line one assistant round appends to the transcript.
 *
 * A turn is written **per provider round** (one assistant message each), not
 * as one whole-turn line: the round is flushed when its outputs are complete —
 * at the next round's first event, or at the turn's end — so a turn that never
 * terminates still leaves every finished round on disk (the rollout record a
 * stuck session otherwise leaves nothing of). Old records wrote one line per
 * turn; the parser accepts both, the shape of a line is identical.
 */
export function assistantRoundLine(input: {
  at: number;
  text: string;
  thinking?: string;
  thinkingSignature?: string;
  thinkSeconds?: number | null;
  turnMs?: number | null;
  tools: StoredTool[];
  error?: string;
  turnStart?: boolean;
}): TranscriptAssistantLine {
  const line: TranscriptAssistantLine = {
    type: "assistant",
    at: input.at,
    text: input.text,
    thinking: input.thinking,
    tools: input.tools,
  };
  if (input.thinkingSignature) line.thinkingSignature = input.thinkingSignature;
  if (input.turnStart) line.turnStart = true;
  if (input.thinkSeconds != null) line.thinkSeconds = input.thinkSeconds;
  if (input.turnMs != null) line.turnMs = input.turnMs;
  if (input.error) line.error = input.error;
  return line;
}

/**
 * The opening of the synthetic summary message a compaction leaves at the head
 * of the model history. Byte-identical to `SUMMARY_PREAMBLE` in
 * `src-tauri/src/agent/compact.rs`: the backend recognizes the message (and
 * refuses to treat it as a round boundary) by this prefix, so a synthesized
 * restore must produce the same string.
 */
export const SUMMARY_PREAMBLE =
  "This session is being continued from a previous conversation that ran out of context";

/** The summary message, worded exactly like the backend's `summary_message`. */
export function summaryMessage(summary: string): AgentChatItem {
  return {
    type: "message",
    role: "user",
    content: [
      {
        type: "text",
        text: `${SUMMARY_PREAMBLE}. The conversation is summarized below:\n\n${summary}\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not preface with "I'll continue" or similar. Pick up the last task as if the break never happened.`,
      },
    ],
  };
}

/**
 * The `history` field of a compact line: model items from the backend, narrow
 * checked at the record edge. Anything malformed is dropped, the way one bad
 * line never makes the record unopenable; an empty result makes the restore
 * fall back to the summary text.
 */
function chatItems(value: unknown): AgentChatItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AgentChatItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    if (v.type !== "message") continue;
    if (v.role !== "user" && v.role !== "assistant") continue;
    if (!Array.isArray(v.content)) continue;
    const blocks = v.content.filter((block): block is AgentContentBlock => {
      if (!block || typeof block !== "object") return false;
      const type = (block as { type?: unknown }).type;
      return (
        type === "text" ||
        type === "thinking" ||
        type === "image" ||
        type === "tool_use" ||
        type === "tool_result"
      );
    });
    if (blocks.length === 0) continue;
    out.push({ type: "message", role: v.role, content: blocks });
  }
  return out.length > 0 ? out : undefined;
}

/** The line one compaction appends: the boundary the UI draws, with the summary it replaced the older rounds with. */
export function compactLine(input: {
  at: number;
  auto: boolean;
  before: number;
  after: number;
  summary: string;
  history?: AgentChatItem[];
}): TranscriptCompactLine {
  const line: TranscriptCompactLine = {
    type: "compact",
    at: input.at,
    auto: input.auto,
    before: input.before,
    after: input.after,
    summary: input.summary,
  };
  if (input.history && input.history.length > 0) line.history = input.history;
  return line;
}

/** Fault-tolerant parsing: bad lines are dropped one by one (a manual edit or an interrupted write must not make the whole history unopenable). */
export function parseTranscript(raw: string | null): TranscriptLine[] {
  if (!raw) return [];
  const out: TranscriptLine[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const v = parsed as Record<string, unknown>;
    const at = typeof v.at === "number" && Number.isFinite(v.at) ? v.at : 0;
    if (v.type === "rewind") {
      // The dropped branch is behind this marker and the messages written
      // before it stay in the prefix; whatever follows the marker is the
      // continuation and is kept as it comes.
      if (typeof v.keep === "number" && Number.isInteger(v.keep) && v.keep >= 0) {
        out.length = Math.min(out.length, v.keep);
      }
      continue;
    }
    if (v.type === "user") {
      out.push({
        type: "user",
        at,
        text: typeof v.text === "string" ? v.text : "",
        images: Array.isArray(v.images) ? v.images.filter(isImage) : undefined,
      });
    } else if (v.type === "assistant") {
      out.push({
        type: "assistant",
        at,
        text: typeof v.text === "string" ? v.text : "",
        thinking: typeof v.thinking === "string" ? v.thinking : "",
        thinkingSignature:
          typeof v.thinkingSignature === "string" ? v.thinkingSignature : undefined,
        thinkSeconds:
          typeof v.thinkSeconds === "number" && Number.isFinite(v.thinkSeconds)
            ? v.thinkSeconds
            : null,
        turnMs: typeof v.turnMs === "number" && Number.isFinite(v.turnMs) ? v.turnMs : undefined,
        tools: tools(v.tools),
        error: typeof v.error === "string" && v.error ? v.error : undefined,
        ...(v.turnStart === true ? { turnStart: true } : {}),
      });
    } else if (v.type === "compact") {
      const before = typeof v.before === "number" && Number.isFinite(v.before) ? v.before : 0;
      const after = typeof v.after === "number" && Number.isFinite(v.after) ? v.after : 0;
      out.push({
        type: "compact",
        at,
        auto: v.auto === true,
        before,
        after,
        summary: typeof v.summary === "string" ? v.summary : "",
        history: chatItems(v.history),
      });
    }
  }
  return out;
}

/**
 * Display-oriented records -> the model-side history.
 *
 * - User line: text + images, in the same order as the backend's
 *   `ChatItem::user_message`.
 * - Assistant line: thinking (with its signature), text, then a `tool_use` per
 *   tool call — the same order the backend assembles (`TurnResult::blocks`).
 *   The thinking block is replayed: MiniMax-M3.1's tool-use contract requires
 *   the full response back each round, dropping it breaks the reasoning chain.
 * - The tools' `tool_result` goes into a user message right after the
 *   assistant line, the way the backend's run_loop writes it. Per-round lines
 *   therefore rebuild the backend history one message per line.
 * - A turn that errored: the backend pushes no assistant message before the
 *   provider returns an error, so nothing is rebuilt here (otherwise the
 *   model would see a half reply that never existed in the history).
 * - **The newest compaction is the base.** Its `history` is exactly what the
 *   backend installed, so the rebuild starts there and replays only the lines
 *   after it. Replaying the whole record instead restores the pre-compaction
 *   transcript — the one that overflowed, which is why the summary was paid
 *   for — and the first request after a restart overflows again. A record from
 *   before the field existed rebuilds the summary message from its text.
 */
export function historyFromTranscript(lines: TranscriptLine[]): AgentChatItem[] {
  const out: AgentChatItem[] = [];
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.type !== "compact") continue;
    out.push(
      ...(line.history && line.history.length > 0 ? line.history : [summaryMessage(line.summary)]),
    );
    start = i + 1;
    break;
  }
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.type === "compact") continue;
    if (line.type === "user") {
      const content: AgentContentBlock[] = [];
      if (line.text) content.push({ type: "text", text: line.text });
      for (const img of line.images ?? []) {
        content.push({ type: "image", media_type: img.mediaType, data: img.data });
      }
      if (content.length > 0) out.push({ type: "message", role: "user", content });
      continue;
    }
    if (line.error) continue;
    const content: AgentContentBlock[] = [];
    if (line.thinking) {
      content.push({
        type: "thinking",
        text: line.thinking,
        signature: line.thinkingSignature ?? "",
      });
    }
    if (line.text) content.push({ type: "text", text: line.text });
    for (const tool of line.tools ?? []) {
      content.push({ type: "tool_use", id: tool.id, name: tool.name, input: tool.input ?? {} });
    }
    if (content.length > 0) out.push({ type: "message", role: "assistant", content });
    const results: AgentContentBlock[] = (line.tools ?? []).map((tool) => ({
      type: "tool_result",
      tool_use_id: tool.id,
      content: tool.output ?? "已中止",
      is_error: tool.ok !== true,
    }));
    if (results.length > 0) out.push({ type: "message", role: "user", content: results });
  }
  return out;
}

/** Title rule: collapse whitespace into a single line, truncate by character; empty text returns an empty string (the caller decides the fallback). */
export function transcriptTitle(text: string, limit = 60): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact ? Array.from(compact).slice(0, limit).join("") : "";
}

/** Session title: the first non-empty user message, single line and truncated; a question mark is the fallback. */
export function sessionTitleFromLines(lines: TranscriptLine[], limit = 60): string {
  for (const line of lines) {
    if (line.type !== "user") continue;
    const text = transcriptTitle(line.text, limit);
    if (text) return text;
  }
  const first = lines.find((l) => l.type === "assistant" && l.text.trim());
  if (first && first.type === "assistant") {
    return transcriptTitle(first.text, limit);
  }
  return "(空会话)";
}
