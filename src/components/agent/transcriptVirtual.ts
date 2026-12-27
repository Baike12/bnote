/**
 * The geometry of the virtualized transcript.
 *
 * The scroller holds a top spacer, the mounted units, and a bottom spacer;
 * this module computes the offsets the spacers must reproduce. Heights come
 * from measurements (a unit that was ever mounted keeps its measured height),
 * and unseen units use one estimate. The estimate is only a placeholder: the
 * same measurement pass that corrects it also keeps the reader's anchor.
 *
 * Pure functions on purpose: the virtualizer in `Transcript.tsx` owns the DOM,
 * these own the arithmetic.
 */
import { unitKey, type TranscriptUnit } from "./transcriptUnits";

/** The vertical gap between units (kept in sync with `.agent-unit`'s margin). */
export const UNIT_GAP = 12;
/** The height used for a unit that has not been measured yet. */
export const UNIT_ESTIMATE = 220;
/** How many units beyond the viewport stay mounted on each side. */
export const UNIT_OVERSCAN = 2;

export interface UnitGeometry {
  /** Content offset of each unit (the first is 0). */
  starts: number[];
  heights: number[];
  /** Full content height, including the trailing gap. */
  total: number;
}

export function unitGeometry(
  units: readonly TranscriptUnit[],
  heights: ReadonlyMap<string, number>,
  estimate = UNIT_ESTIMATE,
  gap = UNIT_GAP,
): UnitGeometry {
  const starts: number[] = [];
  const sizes: number[] = [];
  let at = 0;
  for (const unit of units) {
    starts.push(at);
    const height = heights.get(unitKey(unit)) ?? estimate;
    sizes.push(height);
    at += height + gap;
  }
  return { starts, heights: sizes, total: units.length === 0 ? 0 : at };
}

/**
 * The unit range to mount for a viewport whose content-space top is
 * `viewportTop`. `first`/`last` are inclusive; an empty list yields
 * `{ first: 0, last: -1 }`.
 */
export function visibleUnitRange(
  geometry: UnitGeometry,
  viewportTop: number,
  viewportHeight: number,
  overscan = UNIT_OVERSCAN,
): { first: number; last: number } {
  const count = geometry.starts.length;
  if (count === 0) return { first: 0, last: -1 };
  const top = Math.max(0, viewportTop);
  const bottom = top + Math.max(0, viewportHeight);
  let first = firstEndingAfter(geometry, top);
  let last = lastStartingBefore(geometry, bottom);
  if (last < first) last = first;
  first = Math.max(0, first - overscan);
  last = Math.min(count - 1, last + overscan);
  return { first, last };
}

function firstEndingAfter(geometry: UnitGeometry, offset: number): number {
  let low = 0;
  let high = geometry.starts.length - 1;
  let answer = geometry.starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (geometry.starts[mid] + geometry.heights[mid] > offset) {
      answer = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return answer;
}

function lastStartingBefore(geometry: UnitGeometry, offset: number): number {
  let low = 0;
  let high = geometry.starts.length - 1;
  let answer = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (geometry.starts[mid] < offset) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

/** The reader's place: the unit under the viewport top and the distance into it. */
export interface UnitAnchor {
  /** Absolute start index of the unit. */
  start: number;
  /** Block offset of a sliced turn unit (see `TranscriptUnit.blockStart`); absent = 0. */
  block?: number;
  /**
   * The unit top relative to the viewport top, in DOM terms: negative when the
   * unit starts above the viewport, positive when the viewport shows the
   * scroller's padding above it.
   */
  delta: number;
}

/**
 * The anchor for a content-space offset (0 = top of the unit list). A
 * negative offset is the scroller's top padding above the first unit: the
 * anchor is the first unit with its offset positive, which is what puts the
 * view back at scrollTop 0..padTop rather than snapping it to padTop.
 */
export function anchorAt(
  units: readonly TranscriptUnit[],
  geometry: UnitGeometry,
  contentOffset: number,
): UnitAnchor | null {
  if (units.length === 0) return null;
  const offset = contentOffset;
  let index = lastStartingBefore(geometry, offset + 1);
  if (index < 0) index = 0;
  if (index >= units.length) index = units.length - 1;
  const unit = units[index]!;
  const anchor: UnitAnchor = {
    start: unit.start,
    delta: geometry.starts[index]! - offset,
  };
  if (unit.blockStart !== undefined && unit.blockStart > 0) anchor.block = unit.blockStart;
  return anchor;
}

/**
 * The scrollTop correction one measurement needs, or 0 when it moved nothing
 * the reader can see.
 *
 * A unit is laid out at its real height while the spacer above still holds the
 * height the last render assumed (`before`), so every row below it moves by
 * `delta`. The unit's top is fixed by the content above it, so its old bottom
 * is its fixed top plus the height it had: `rectTop + before`.
 *
 * The reader's anchor is the content at the viewport top. Only a unit whose
 * old bottom sat above that anchor moved it — every visible row then shifted
 * by `delta`, and the measurement is paid back. A unit that straddles the top
 * edge is what the reader is looking at: its own content did not move (the
 * unit grew at its bottom, or the estimate was its whole box), so paying the
 * delta would drag the view into the unit by thousands of pixels for the tall
 * live rows — an html preview that mounts at its real height (2026-12-10).
 * Growth inside such a unit is the block observer's job.
 *
 * `before` is the estimate for a unit that was never mounted and its previous
 * measurement otherwise; the rule is the same for both, because the anchor
 * does not care whether the height it already had was measured.
 */
export function measurementShift(
  rectTop: number,
  before: number,
  viewportTop: number,
  delta: number,
): number {
  if (delta === 0) return 0;
  return rectTop + before <= viewportTop ? delta : 0;
}

/** The scrollTop that puts `anchor` back where it was, or null when its unit is gone. */
export function scrollTopForAnchor(
  units: readonly TranscriptUnit[],
  geometry: UnitGeometry,
  anchor: UnitAnchor,
  padTop: number,
): number | null {
  if (units.length === 0) return null;
  const block = anchor.block ?? 0;
  let low = 0;
  let high = units.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const unit = units[mid]!;
    const unitBlock = unit.blockStart ?? 0;
    if (unit.start === anchor.start && unitBlock === block) {
      return Math.max(0, padTop + geometry.starts[mid]! - anchor.delta);
    }
    if (unit.start < anchor.start || (unit.start === anchor.start && unitBlock < block)) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return null;
}
