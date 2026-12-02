/**
 * The transcript's virtual units.
 *
 * A unit is one turn: the user message (or notice) that starts it plus every
 * assistant entry that answers it. Virtualizing per row would split a reply
 * from its question and remount half a turn on every scroll; a turn is the
 * smallest block the reader experiences as one thing (ZCode's
 * `ConversationTurnRenderUnit`, same boundary).
 */
import type { ChatEntry } from "./model";

export interface TranscriptUnit {
  /** Absolute index of the unit's first entry (kept stable while a tail streams). */
  start: number;
  /** Absolute index one past the unit's last entry. */
  end: number;
}

/** Group entries into turns. Notices and compaction boundaries start their own unit; a stray assistant entry does too. */
export function buildTranscriptUnits(entries: readonly ChatEntry[]): TranscriptUnit[] {
  const units: TranscriptUnit[] = [];
  let start = 0;
  for (let i = 1; i < entries.length; i += 1) {
    const role = entries[i].role;
    if (role === "user" || role === "notice" || role === "compact") {
      units.push({ start, end: i });
      start = i;
    }
  }
  if (entries.length > 0) units.push({ start, end: entries.length });
  return units;
}

/** The index of the unit that holds absolute entry `index`, or -1. */
export function unitIndexForEntry(units: readonly TranscriptUnit[], index: number): number {
  let low = 0;
  let high = units.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const unit = units[mid];
    if (index < unit.start) high = mid - 1;
    else if (index >= unit.end) low = mid + 1;
    else return mid;
  }
  return -1;
}
