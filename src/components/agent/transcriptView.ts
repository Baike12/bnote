/**
 * Per-conversation reading position.
 *
 * Switching sessions does not keep the transcript tree (the rows unmount), so
 * the reader's place has to outlive the conversation's DOM. One entry per
 * conversation: the unit that sat under the viewport top, the distance into
 * it, and whether the reader was following the tail. The panel owns one
 * instance (`AgentPanel` creates it and passes it to the transcript and to
 * the scroll hook), so there is a single writer of this state.
 */
import type { UnitAnchor } from "./transcriptVirtual";

export interface TranscriptView extends UnitAnchor {
  /** The reader was at the newest row (a streaming reply may follow it). */
  atEnd: boolean;
}

/**
 * The identity a conversation's view state is stored under.
 *
 * Not the `Conv.key`: an idle conversation is dropped on a switch and gets a
 * fresh key when it is restored, so keyed state would never be found again.
 * The transcript path (or the record id before the path is known) survives the
 * drop, which is what makes a switch back restore the reader's place.
 */
export function transcriptViewKey(
  conv: { key: string; transcriptPath?: string | null; sessionFileId?: string | null } | null,
): string {
  if (conv === null) return "welcome";
  return conv.transcriptPath || conv.sessionFileId || conv.key;
}

export interface TranscriptViewMemory {
  get(conversationKey: string): TranscriptView | undefined;
  set(conversationKey: string, view: TranscriptView): void;
  delete(conversationKey: string): void;
  clear(): void;
}

/** A bounded map keeps a long session hopper from growing without limit. */
export const TRANSCRIPT_VIEW_LIMIT = 32;

/** One instance for the whole app: see `agentTranscriptViews`. */
export function createTranscriptViewMemory(limit = TRANSCRIPT_VIEW_LIMIT): TranscriptViewMemory {
  // Insertion order is the LRU order: a set re-inserts the key.
  const views = new Map<string, TranscriptView>();
  return {
    get(key) {
      const view = views.get(key);
      if (view !== undefined) {
        views.delete(key);
        views.set(key, view);
      }
      return view;
    },
    set(key, view) {
      views.delete(key);
      views.set(key, view);
      while (views.size > limit) {
        const oldest = views.keys().next();
        if (oldest.done) break;
        views.delete(oldest.value);
      }
    },
    delete(key) {
      views.delete(key);
    },
    clear: () => views.clear(),
  };
}

/**
 * The app-wide reading positions.
 *
 * A panel is disposable: leaving its scope (another mode, another project)
 * unmounts it after the idle grace, and coming back builds a new one. The
 * reader's place therefore cannot live in the panel's own hook instance —
 * it belongs to the session record, like the transcript itself. One memory
 * for every panel and every mount; the LRU bound is the same.
 */
export const agentTranscriptViews = createTranscriptViewMemory();
