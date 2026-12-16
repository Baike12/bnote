import type { AgentImage } from "@/study/agentImages";
import { getConfigSnapshot, persistConfig, type PersistedConfig } from "@/state/persist";
import type { Conv } from "./model";

/**
 * The agent composer's unsent drafts, one per conversation.
 *
 * A draft belongs to the conversation the user was typing in, never to the
 * view that happens to be mounted: switching sessions, opening a side
 * question, leaving a project (the panel unmounts after its idle grace) and
 * coming back all land on that conversation's own draft. The scope's pending
 * new session owns one shared slot (`new`) until its first message creates a
 * record, so a fresh session's draft survives a trip through another session
 * and the "+ new session" button.
 *
 * The text is persisted through the app config (the store outlives the panel
 * and the process); the pasted images stay in memory because a base64
 * screenshot would make every debounced config write megabytes large.
 */

export interface AgentDraft {
  text: string;
  /** Pasted / picked images waiting with the text; session-only (not persisted). */
  images: AgentImage[];
}

/** Upper bound of remembered drafts; the least recently written ones go first. */
const MAX_DRAFTS = 100;

function sameImages(a: readonly AgentImage[], b: readonly AgentImage[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((img, i) => img.mediaType === b[i].mediaType && img.data === b[i].data);
}

export function isDraftEmpty(draft: AgentDraft): boolean {
  return draft.text === "" && draft.images.length === 0;
}

/**
 * The draft slot of a conversation inside one panel scope.
 *
 * Saved sessions are keyed by their record id, so the draft follows the
 * session across a family rebuild (which mints a new in-memory conv key).
 * A fresh session has no record yet: until its first message arrives it
 * shares the scope's `new` slot, which is what brings its draft back when the
 * user opens a new session again. Subagent timelines are read-only and own no
 * draft.
 */
export function draftKeyFor(
  scopeKey: string,
  conv: Pick<
    Conv,
    "key" | "parent" | "agent" | "sessionFileId" | "sessionId" | "fresh" | "entries"
  > | null,
): string | null {
  if (!conv || conv.agent) return null;
  let identity: string;
  if (conv.parent) {
    identity = conv.sessionFileId ? `session:${conv.sessionFileId}` : `aux:${conv.key}`;
  } else if (conv.fresh && conv.entries.length === 0) {
    identity = "new";
  } else if (conv.sessionFileId) {
    identity = `session:${conv.sessionFileId}`;
  } else if (conv.sessionId) {
    identity = `live:${conv.sessionId}`;
  } else {
    identity = `conv:${conv.key}`;
  }
  return `${scopeKey}\u0000${identity}`;
}

class AgentDraftStore {
  private live = new Map<string, { draft: AgentDraft; at: number }>();
  private hydrated = false;

  private hydrate(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    const saved = getConfigSnapshot().agentDrafts;
    if (!saved) return;
    for (const [key, entry] of Object.entries(saved)) {
      if (!entry || typeof entry.text !== "string" || entry.text === "") continue;
      this.live.set(key, { draft: { text: entry.text, images: [] }, at: entry.at || 0 });
    }
  }

  get(key: string): AgentDraft | null {
    this.hydrate();
    const entry = this.live.get(key);
    if (!entry) return null;
    return { text: entry.draft.text, images: entry.draft.images.slice() };
  }

  set(key: string, draft: AgentDraft | null): void {
    this.hydrate();
    const text = draft?.text ?? "";
    const images = draft?.images ?? [];
    if (text === "" && images.length === 0) {
      if (!this.live.delete(key)) return;
    } else {
      const existing = this.live.get(key);
      if (existing && existing.draft.text === text && sameImages(existing.draft.images, images)) {
        return;
      }
      // Re-insert so the map's order is the last-written order (the prune
      // target below).
      this.live.delete(key);
      this.live.set(key, { draft: { text, images: images.slice() }, at: Date.now() });
      while (this.live.size > MAX_DRAFTS) {
        const oldest = this.live.keys().next().value;
        if (oldest === undefined) break;
        this.live.delete(oldest);
      }
    }
    this.persist();
  }

  clear(key: string): void {
    this.set(key, null);
  }

  /** The same conversation changed its draft slot (a fresh session gained its record id): carry its draft along. */
  move(from: string, to: string): void {
    if (from === to) return;
    this.hydrate();
    const entry = this.live.get(from);
    if (!entry) return;
    this.live.delete(from);
    if (!this.live.has(to)) this.live.set(to, entry);
    this.persist();
  }

  /** Drop the in-memory copy so the next access re-reads the persisted config (tests). */
  reset(): void {
    this.live.clear();
    this.hydrated = false;
  }

  private persist(): void {
    const drafts: NonNullable<PersistedConfig["agentDrafts"]> = {};
    for (const [key, entry] of this.live) {
      if (entry.draft.text !== "") drafts[key] = { text: entry.draft.text, at: entry.at };
    }
    persistConfig({ ...getConfigSnapshot(), agentDrafts: drafts });
  }
}

export const agentDrafts = new AgentDraftStore();

/** Test seam: forget every in-memory draft and re-hydrate from the config snapshot. */
export function resetAgentDrafts(): void {
  agentDrafts.reset();
}
