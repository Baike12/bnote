/**
 * Parsed session records of the current family, read off the switch path.
 *
 * A family restore learns every member's record path at once, but only the
 * landing session is started. Without this memory the first switch to an
 * auxiliary session reads its record from disk and parses it inside the
 * activation: the popup paints a loading placeholder for one or more frames
 * and the transcript grows in a second commit. Prefetching the read at
 * family-restore time lets the activation take the already-parsed record from
 * memory and commit the populated conversation in one synchronous step.
 *
 * Owner: the session flow (one instance per panel, reset on every family
 * restore). A missing or unreadable record is stored as null, so the
 * activation still reports the empty record instead of reading again. A reset
 * makes every read still in flight from the old family stale, so its result
 * cannot land in the new family's memory.
 */
import type { ParsedTranscript, TranscriptCache } from "./transcriptCache";

export interface RecordPrefetch {
  /** Starts the background read+parse for `path` unless it was already requested. */
  request(path: string, read: () => Promise<string | null>): void;
  /** The settled parse in memory (null = unreadable/empty), or undefined while pending. */
  peek(path: string): ParsedTranscript | null | undefined;
  /** The settled parse, or the shared in-flight read (starting one when absent). */
  wait(path: string, read: () => Promise<string | null>): Promise<ParsedTranscript | null>;
  /** Drops every record (a new family / scope replaces the old one). */
  reset(): void;
}

export function createRecordPrefetch(cache: TranscriptCache): RecordPrefetch {
  const settled = new Map<string, ParsedTranscript | null>();
  const pending = new Map<string, Promise<ParsedTranscript | null>>();
  let epoch = 0;

  const start = (
    path: string,
    read: () => Promise<string | null>,
  ): Promise<ParsedTranscript | null> => {
    const existing = pending.get(path);
    if (existing) return existing;
    const mine = epoch;
    const job: Promise<ParsedTranscript | null> = read()
      .then((raw) => {
        const parsed = raw === null ? null : cache.get(path, raw);
        if (mine === epoch) settled.set(path, parsed);
        return parsed;
      })
      .catch(() => {
        if (mine === epoch) settled.set(path, null);
        return null;
      })
      .finally(() => {
        if (pending.get(path) === job) pending.delete(path);
      });
    pending.set(path, job);
    return job;
  };

  return {
    request(path, read) {
      if (settled.has(path) || pending.has(path)) return;
      void start(path, read);
    },
    peek(path) {
      return settled.get(path);
    },
    wait(path, read) {
      const done = settled.get(path);
      if (done !== undefined) return Promise.resolve(done);
      return start(path, read);
    },
    reset() {
      epoch += 1;
      settled.clear();
      pending.clear();
    },
  };
}
