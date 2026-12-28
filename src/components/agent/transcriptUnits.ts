/**
 * The transcript's virtual units.
 *
 * A unit starts at a semantic boundary — a user message, a notice, or a
 * compaction boundary — and holds the rows that answer it up to a fixed
 * render budget of {@link UNIT_MAX_BLOCKS} blocks. A "block" is one text
 * stretch, one work run (thinking and tool cards), or one non-assistant row;
 * a long agent turn with dozens of rounds is therefore split across several
 * consecutive units instead of mounting as one unbounded subtree.
 *
 * The budget exists because a unit's DOM is mounted whole: on 2026-12-27 one
 * 81-round turn mounted as a single unit put 1,686 `<details>` elements and
 * thousands of layout objects in the WebView, and WebKit's IME caret-rect
 * walk over that DOM froze the app for minutes at a time. A turn is still the
 * semantic grouping, but it is no longer the unit of mounting.
 *
 * Splitting is prefix-deterministic: a slice boundary depends only on the
 * blocks before it, so streaming appends never re-key or remount earlier
 * units; only the trailing slice grows.
 */
import type { ChatEntry } from "./model";
import { turnBlockCount } from "./turnBlocks";

/**
 * Most blocks one virtual unit may render. Sized so a mounted window (the
 * viewport, a few units above and below) holds a bounded number of rendered
 * blocks — text stretches and whole work runs, whose rows mount only while
 * their fold is open; the gate test locks the ceiling.
 */
export const UNIT_MAX_BLOCKS = 8;

export interface TranscriptUnit {
  /** Absolute index of the unit's first entry (kept stable while a tail streams). */
  start: number;
  /** Absolute index one past the unit's last entry. */
  end: number;
  /**
   * When the unit's last entry is an assistant turn sliced across units: the
   * first block index this slice renders. Absent (0) for the turn's first
   * slice and for unsplit entries.
   */
  blockStart?: number;
  /**
   * End (exclusive) of the block slice on the unit's last entry. Absent means
   * "through the end of the turn" — the trailing slice grows while the turn
   * streams.
   */
  blockEnd?: number;
}

/** The reading anchor's identity for a unit: its entry start and, for a sliced turn, its block offset. */
export function anchorKey(anchor: { start: number; block?: number }): string {
  return anchor.block ? `${anchor.start}:${anchor.block}` : `${anchor.start}`;
}

/** Stable identity of a unit: entry start plus the block offset of a split turn slice. */
export function unitKey(unit: TranscriptUnit): string {
  return anchorKey({ start: unit.start, block: unit.blockStart });
}

/** Blocks one entry occupies in a unit's budget: a turn's rendered blocks, or one row. */
export function entryBlockCount(entry: ChatEntry): number {
  if (entry.role === "assistant" && entry.turn) {
    return Math.max(1, turnBlockCount(entry.turn));
  }
  return 1;
}

function startsUnit(entry: ChatEntry): boolean {
  return entry.role === "user" || entry.role === "notice" || entry.role === "compact";
}

/**
 * Partition entries into bounded units. Semantic entries (user / notice /
 * compact) always start a new unit; inside a unit, a long assistant turn is
 * sliced into consecutive units of at most `maxBlocks` rendered blocks.
 */
export function buildTranscriptUnits(
  entries: readonly ChatEntry[],
  maxBlocks: number = UNIT_MAX_BLOCKS,
): TranscriptUnit[] {
  const limit = Math.max(1, Math.floor(maxBlocks));
  const units: TranscriptUnit[] = [];
  let i = 0;
  while (i < entries.length) {
    const start = i;
    let used = 0;
    let sliced = false;
    while (i < entries.length) {
      const entry = entries[i]!;
      if (i > start && (startsUnit(entry) || used >= limit)) break;
      const blocks = entryBlockCount(entry);
      const remaining = limit - used;
      if (blocks <= remaining) {
        used += blocks;
        i += 1;
        continue;
      }
      // blocks > remaining >= 1: only a multi-block assistant turn reaches
      // here (a one-block entry always fits or starts its own unit).
      const firstSlice = remaining;
      units.push({ start, end: i + 1, blockEnd: firstSlice });
      for (let b = firstSlice; b < blocks; b += limit) {
        if (b + limit >= blocks) {
          // Trailing slice: open-ended so a streaming tail grows in place.
          units.push({ start: i, end: i + 1, blockStart: b });
        } else {
          units.push({ start: i, end: i + 1, blockStart: b, blockEnd: b + limit });
        }
      }
      i += 1;
      sliced = true;
      break;
    }
    if (sliced) continue;
    if (i > start) {
      units.push({ start, end: i });
    } else {
      // Never stall: a unit always consumes at least the entry it starts at.
      units.push({ start, end: start + 1 });
      i = start + 1;
    }
  }
  return units;
}

/** The index of the unit that holds absolute entry `index`, or -1. */
export function unitIndexForEntry(units: readonly TranscriptUnit[], index: number): number {
  let low = 0;
  let high = units.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const unit = units[mid];
    if (!unit) break;
    if (index < unit.start) high = mid - 1;
    else if (index >= unit.end) low = mid + 1;
    else return mid;
  }
  return -1;
}
