/**
 * One commit's scroll decision for the virtualized transcript.
 *
 * The layout effect in `Transcript.tsx` runs after every commit and has to do
 * two things that feed each other: mount the window the scroll offset covers,
 * and put a pending restore (or the tail pin) back at its exact offset. Both
 * are decided here, together, because the order between them is a contract,
 * not an implementation detail: the window is always derived from the
 * **committed** offset, before this frame's write. Deriving it from the offset
 * the write just produced lets the two feed each other — a unit that only the
 * new window mounts still holds its estimate in the spacer until it is
 * measured, so the anchor sits at a different offset in the two windows and
 * every alignment crosses the boundary back (React aborts the nested update
 * loop with error #185).
 *
 * Pure on purpose: the DOM reads (scrollTop, rects) stay in the component, so
 * the convergence of the pair can be simulated and tested without a layout
 * engine — see `transcriptFrame.test.ts`.
 */
import type { TranscriptUnit } from "./transcriptUnits";
import {
  scrollTopForAnchor,
  visibleUnitRange,
  type UnitAnchor,
  type UnitGeometry,
} from "./transcriptVirtual";

export interface ScrollFrameInput {
  /** The scroll offset the commit was rendered at. */
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** The scroller's viewport-top in viewport coordinates. */
  scrollerTop: number;
  /** The restore anchor unit's top in viewport coordinates; null when it is not mounted. */
  anchorTop: number | null;
  restore: UnitAnchor | null;
  atEnd: boolean;
  units: readonly TranscriptUnit[];
  geometry: UnitGeometry;
  padTop: number;
  viewport: number;
}

export interface ScrollFramePlan {
  /** The units this commit should have mounted (inclusive). */
  range: { first: number; last: number };
  /** The scrollTop this frame writes, or null to leave the position alone. */
  write: number | null;
  /** The restore anchor names a unit this conversation no longer has. */
  dropRestore: boolean;
}

export function planScrollFrame(input: ScrollFrameInput): ScrollFramePlan {
  // The window follows the committed offset — the one the rendered DOM was
  // laid out for — never the offset written below.
  const range = visibleUnitRange(input.geometry, input.scrollTop - input.padTop, input.viewport);
  const { restore } = input;
  let write: number | null = null;
  let dropRestore = false;
  if (restore !== null) {
    if (input.anchorTop !== null) {
      // The anchor unit's own top is the one truth: the geometry guess carries
      // the height error of every unmeasured unit above it, the DOM does not.
      const delta = input.anchorTop - input.scrollerTop;
      const next = input.scrollTop + (delta - restore.delta);
      if (Math.abs(next - input.scrollTop) > 0.5) write = next;
    } else {
      // Not mounted yet: keep the guess current against the geometry measured
      // so far, so the next commit mounts the unit. Give up if the unit left
      // the conversation (`scrollTopForAnchor` returns null only then).
      const target = scrollTopForAnchor(input.units, input.geometry, restore, input.padTop);
      if (target !== null && Math.abs(target - input.scrollTop) > 1) write = target;
      else if (target === null) dropRestore = true;
    }
  } else if (input.atEnd) {
    const bottom = input.scrollHeight - input.clientHeight;
    if (Math.abs(input.scrollTop - bottom) > 0.5) write = bottom;
  }
  return { range, write, dropRestore };
}
