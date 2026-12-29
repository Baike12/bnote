import { createVaultJsonStore } from "@/study/vaultJson";
import { hash53 } from "@/study/webAnnotations";

/**
 * Highlights of the agent panel: bright yellow marks over the prose of an
 * assistant reply and over the page of an `html` preview.
 *
 * An anchor is the quoted text plus its surrounding context and the offset it
 * had when it was created — never pixels. The panel virtualizes the transcript
 * (rows unmount and remount as they scroll), streams replies (the text is
 * rebuilt every frame) and re-renders markdown into fresh DOM, so a highlight
 * is resolved again against the live text every time it is drawn. A message
 * that was edited, resent or regenerated no longer matches its anchor and the
 * highlight silently disappears instead of landing on the wrong words.
 *
 * Storage is one file per session, beside its transcript record:
 * `<session>.annotations.json`. A session without a record (a fresh one, a
 * subagent's live view) keeps its highlights in memory until the record
 * exists.
 */
export interface HighlightAnchor {
  quote: string;
  prefix: string;
  suffix: string;
  /** The offset in the rendered text stream at creation time, a hint when the anchor is relocated. */
  offset: number;
}

/**
 * Where a highlight lives. `md` names one assistant prose message: its index
 * among the stored messages (notices are display-only and never counted, so a
 * notice appearing or vanishing never shifts it) and the text step's start
 * offset inside the turn (0 for a plain assistant entry). `html` names one
 * preview document by the fingerprint of its source, so the same markup always
 * finds its highlights again.
 */
export type HighlightTarget =
  { kind: "md"; entry: number; step: number } | { kind: "html"; code: string };

export interface AgentHighlight extends HighlightAnchor {
  id: string;
  target: HighlightTarget;
  createdAt: number;
}

export interface AgentHighlightFile {
  version: 1;
  highlights: AgentHighlight[];
}

/** Context kept on each side of a quote; the same window as the web annotations. */
export const HIGHLIGHT_CONTEXT = 40;
/** Longest quotable selection. */
export const MAX_QUOTE = 2000;
/** Cap per session, same as the web annotation list. */
export const MAX_HIGHLIGHTS = 800;

function nonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function normalizeAnchor(record: Record<string, unknown>): HighlightAnchor | null {
  const quote = typeof record.quote === "string" ? record.quote : "";
  if (!quote.trim()) return null;
  return {
    quote: quote.slice(0, MAX_QUOTE),
    prefix: typeof record.prefix === "string" ? record.prefix.slice(-HIGHLIGHT_CONTEXT) : "",
    suffix: typeof record.suffix === "string" ? record.suffix.slice(0, HIGHLIGHT_CONTEXT) : "",
    offset:
      typeof record.offset === "number" && Number.isFinite(record.offset) && record.offset > 0
        ? Math.floor(record.offset)
        : 0,
  };
}

function normalizeTarget(value: unknown): HighlightTarget | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "md") {
    if (!nonNegativeInt(record.entry) || !nonNegativeInt(record.step)) return null;
    return { kind: "md", entry: record.entry, step: record.step };
  }
  if (record.kind === "html" && typeof record.code === "string" && record.code) {
    return { kind: "html", code: record.code };
  }
  return null;
}

export function normalizeAgentHighlights(value: unknown): AgentHighlight[] {
  if (!Array.isArray(value)) return [];
  const out: AgentHighlight[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id || seen.has(id)) continue;
    const anchor = normalizeAnchor(record);
    const target = normalizeTarget(record.target);
    if (!anchor || !target) continue;
    seen.add(id);
    out.push({
      id,
      target,
      ...anchor,
      createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    });
  }
  return out.slice(-MAX_HIGHLIGHTS);
}

export function parseAgentHighlightFile(raw: string | null): AgentHighlightFile {
  const empty: AgentHighlightFile = { version: 1, highlights: [] };
  if (!raw) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  if (!record) return empty;
  return { version: 1, highlights: normalizeAgentHighlights(record.highlights) };
}

/** The highlight file of one session: its transcript record with the extension swapped. */
export function highlightFilePath(transcriptPath: string | null): string | null {
  if (!transcriptPath) return null;
  const base = transcriptPath.endsWith(".jsonl")
    ? transcriptPath.slice(0, -".jsonl".length)
    : transcriptPath;
  return `${base}.annotations.json`;
}

/**
 * The identity of one preview document: its source length and hash. Two
 * identical html blocks are the same document and share their highlights; a
 * changed source (an edited or still-streaming reply) is a different one and
 * starts empty.
 */
export function codeFingerprint(code: string): string {
  return `${code.length}:${hash53(code)}`;
}

export function newHighlightId(): string {
  return `hl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Stored ∪ local by id; the local one wins, the same rule as the web annotations. */
export function mergeHighlights(
  base: readonly AgentHighlight[],
  local: readonly AgentHighlight[],
): AgentHighlight[] {
  const byId = new Map<string, AgentHighlight>();
  for (const a of base) byId.set(a.id, a);
  for (const a of local) byId.set(a.id, a);
  return [...byId.values()];
}

/** The same shape, for the anchors a preview frame reports back (it owns their ids). */
export function htmlHighlights(code: string, value: unknown): AgentHighlight[] {
  if (!Array.isArray(value)) return [];
  const out: AgentHighlight[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id || seen.has(id)) continue;
    const anchor = normalizeAnchor(record);
    if (!anchor) continue;
    seen.add(id);
    out.push({
      id,
      target: { kind: "html", code },
      ...anchor,
      createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    });
  }
  return out;
}

const store = createVaultJsonStore<AgentHighlightFile>({
  pathFor: (_root, path) => path,
  empty: () => ({ version: 1, highlights: [] }),
  parse: parseAgentHighlightFile,
  serialize: (file) => JSON.stringify(file),
});

/** Read one session's highlights (a missing or broken file reads as none). */
export async function loadAgentHighlights(path: string): Promise<AgentHighlight[]> {
  return (await store.load("", path)).highlights;
}

export function saveAgentHighlights(path: string, list: readonly AgentHighlight[]): void {
  store.update("", path, () => ({ version: 1, highlights: normalizeAgentHighlights(list) }));
}

export function flushAgentHighlights(): void {
  store.flush();
}
