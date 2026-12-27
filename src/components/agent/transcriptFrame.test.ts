import { describe, expect, it } from "vitest";
import { planScrollFrame, type ScrollFrameInput } from "./transcriptFrame";
import { UNIT_GAP, unitGeometry, visibleUnitRange, type UnitGeometry } from "./transcriptVirtual";
import { unitKey, type TranscriptUnit } from "./transcriptUnits";

/**
 * The commit-order contract, simulated.
 *
 * A layout effect that both moves the scroll position and derives the mounted
 * window from it is a feedback pair. Under the pre-fix order (window derived
 * from the offset the write had just produced) a unit that only the new window
 * mounts still held its estimate in the spacer until it was measured, so the
 * anchor sat at a different offset in the two windows and every alignment
 * crossed the boundary back: React aborted the nested update loop with error
 * #185 (reproduced 2026-12-04 in the browser, a parked panel returning into
 * the study column).
 *
 * jsdom cannot reach this class (no layout engine); the loop is reachable by
 * simulating the scroller from the same numbers the component reads. The
 * control below is the pre-fix order: it must fail the same property, so the
 * test cannot go silent if the contract is reverted.
 */

const VIEWPORT = 900;
const PAD_TOP = 16;
const UNITS: TranscriptUnit[] = Array.from({ length: 14 }, (_, i) => ({
  start: i * 2,
  end: i * 2 + 2,
}));
/** Rendered heights. Unit 6 is the one the incident's estimate was wrong for. */
const REAL = UNITS.map((_, i) => 240 + ((i * 97) % 180));
const UNMEASURED = 6;

function geometryOf(measured: ReadonlyMap<string, number>): UnitGeometry {
  return unitGeometry(UNITS, measured);
}

/** Every unit measured but `UNMEASURED` (an estimate stands in until it mounts). */
function measuredHeights(): Map<string, number> {
  const measured = new Map<string, number>();
  UNITS.forEach((unit, i) => {
    if (i !== UNMEASURED) measured.set(unitKey(unit), REAL[i]);
  });
  return measured;
}

/** The DOM the scroller lays out for one mounted window. */
function layout(geometry: UnitGeometry, first: number, last: number) {
  const topSpacer = first > 0 ? geometry.starts[first] : 0;
  const tops = new Map<number, number>();
  let y = topSpacer;
  for (let i = first; i <= last; i += 1) {
    tops.set(UNITS[i].start, y);
    y += REAL[i] + UNIT_GAP;
  }
  const lastEnd =
    last >= 0 ? geometry.starts[last] + geometry.heights[last] + UNIT_GAP : geometry.total;
  const bottomSpacer = Math.max(0, geometry.total - lastEnd);
  return { tops, scrollHeight: PAD_TOP + y + bottomSpacer };
}

interface FrameState {
  scrollTop: number;
  first: number;
  last: number;
  restore: { start: number; delta: number } | null;
  atEnd: boolean;
}

type Planner = (input: ScrollFrameInput) => {
  range: { first: number; last: number };
  write: number | null;
  dropRestore: boolean;
};

/** The pre-fix order, kept as the control: the window follows the offset the write produced. */
const planBeforeFix: Planner = (input) => {
  const plan = planScrollFrame(input);
  if (plan.write === null) return plan;
  return {
    ...plan,
    range: visibleUnitRange(input.geometry, plan.write - input.padTop, input.viewport),
  };
};

/** One commit: read the layout of the state, decide, apply the write, commit the window. */
function commit(
  planner: Planner,
  geometry: UnitGeometry,
  state: FrameState,
): { state: FrameState; windowChanged: boolean } {
  const { tops, scrollHeight } = layout(geometry, state.first, state.last);
  const anchorTop =
    state.restore !== null && tops.has(state.restore.start)
      ? PAD_TOP + tops.get(state.restore.start)! - state.scrollTop
      : null;
  const plan = planner({
    scrollTop: state.scrollTop,
    scrollHeight,
    clientHeight: VIEWPORT,
    scrollerTop: 0,
    anchorTop,
    restore: state.restore,
    atEnd: state.atEnd,
    units: UNITS,
    geometry,
    padTop: PAD_TOP,
    viewport: VIEWPORT,
  });
  // The commit also re-lays the content out for the new window; the browser
  // clamps the offset against that height.
  const { scrollHeight: nextHeight } = layout(geometry, plan.range.first, plan.range.last);
  const maxTop = Math.max(0, nextHeight - VIEWPORT);
  const target = plan.write === null ? state.scrollTop : plan.write;
  const scrollTop = Math.min(maxTop, Math.max(0, target));
  return {
    state: {
      scrollTop,
      first: plan.range.first,
      last: plan.range.last,
      restore: plan.dropRestore ? null : state.restore,
      atEnd: state.atEnd,
    },
    windowChanged: plan.range.first !== state.first || plan.range.last !== state.last,
  };
}

/** The commits one browser task runs: layout effects may set state until React throws. */
function runFrame(planner: Planner, geometry: UnitGeometry, start: FrameState) {
  let state = start;
  for (let commits = 1; commits <= 60; commits += 1) {
    const result = commit(planner, geometry, state);
    state = result.state;
    if (!result.windowChanged) return { state, commits };
  }
  return { state, commits: Infinity };
}

/**
 * The anchor's delta as the reader recorded it: in a window where every unit
 * was measured. The state this frame starts from may not mount that unit.
 */
function recordedDelta(
  geometry: UnitGeometry,
  first: number,
  last: number,
  start: number,
  scrollTop: number,
): number | null {
  const { tops } = layout(geometry, first, last);
  const top = tops.get(start);
  return top === undefined ? null : PAD_TOP + top - scrollTop;
}

describe("planScrollFrame", () => {
  const geometry = geometryOf(measuredHeights());

  it("mounts the window the committed offset covers, not the one its write would cover", () => {
    const scrollTop = geometry.starts[8] + 20;
    const restore = { start: UNITS[9].start, delta: -400 };
    const plan = planScrollFrame({
      scrollTop,
      scrollHeight: 6000,
      clientHeight: VIEWPORT,
      scrollerTop: 0,
      anchorTop: null,
      restore,
      atEnd: false,
      units: UNITS,
      geometry,
      padTop: PAD_TOP,
      viewport: VIEWPORT,
    });
    expect(plan.range).toEqual(visibleUnitRange(geometry, scrollTop - PAD_TOP, VIEWPORT));
    expect(plan.write).toBe(PAD_TOP + geometry.starts[9] - restore.delta);
  });

  it("aligns a mounted anchor against its own DOM top", () => {
    const plan = planScrollFrame({
      scrollTop: 1000,
      scrollHeight: 6000,
      clientHeight: VIEWPORT,
      scrollerTop: 24,
      anchorTop: 500,
      restore: { start: UNITS[4].start, delta: -200 },
      atEnd: false,
      units: UNITS,
      geometry,
      padTop: PAD_TOP,
      viewport: VIEWPORT,
    });
    // The anchor sits 476px below the scroller top; it belongs at -200.
    expect(plan.write).toBe(1000 + (476 - -200));
  });

  it("leaves an aligned anchor alone", () => {
    const plan = planScrollFrame({
      scrollTop: 1000,
      scrollHeight: 6000,
      clientHeight: VIEWPORT,
      scrollerTop: 24,
      anchorTop: 24 - 200,
      restore: { start: UNITS[4].start, delta: -200 },
      atEnd: false,
      units: UNITS,
      geometry,
      padTop: PAD_TOP,
      viewport: VIEWPORT,
    });
    expect(plan.write).toBeNull();
  });

  it("drops a restore whose unit left the conversation", () => {
    const plan = planScrollFrame({
      scrollTop: 1000,
      scrollHeight: 6000,
      clientHeight: VIEWPORT,
      scrollerTop: 0,
      anchorTop: null,
      restore: { start: 999, delta: 0 },
      atEnd: false,
      units: UNITS,
      geometry,
      padTop: PAD_TOP,
      viewport: VIEWPORT,
    });
    expect(plan.dropRestore).toBe(true);
  });

  it("pins the tail only when it is not at the bottom yet", () => {
    const input: ScrollFrameInput = {
      scrollTop: 1000,
      scrollHeight: 6000,
      clientHeight: VIEWPORT,
      scrollerTop: 0,
      anchorTop: null,
      restore: null,
      atEnd: true,
      units: UNITS,
      geometry,
      padTop: PAD_TOP,
      viewport: VIEWPORT,
    };
    expect(planScrollFrame(input).write).toBe(5100);
    expect(planScrollFrame({ ...input, scrollTop: 5100 }).write).toBeNull();
  });
});

describe("one commit cannot feed the next", () => {
  const geometry = geometryOf(measuredHeights());
  const anchorIndex = 10;

  /** Start states around every window boundary, with a place recorded elsewhere. */
  function cases(): FrameState[] {
    const out: FrameState[] = [];
    for (let i = 1; i < UNITS.length; i += 1) {
      for (let dx = -66; dx <= 66; dx += 11) {
        const scrollTop = Math.max(0, geometry.starts[i] - PAD_TOP + dx);
        const stale = visibleUnitRange(geometry, scrollTop - PAD_TOP + 33, VIEWPORT);
        // The reader's place as recorded while that other window was mounted.
        const delta = recordedDelta(
          geometry,
          stale.first,
          stale.last,
          UNITS[anchorIndex].start,
          scrollTop,
        );
        if (delta === null) continue;
        out.push({
          scrollTop,
          first: stale.first,
          last: stale.last,
          restore: { start: UNITS[anchorIndex].start, delta },
          atEnd: false,
        });
      }
    }
    return out;
  }

  it("the window settles inside one task", () => {
    // React throws after 50 nested updates; a task that changes the window on
    // every commit never ends. The plan must stop changing the window on the
    // commit following its own write.
    let worst = 0;
    for (const start of cases()) {
      const { commits } = runFrame(planScrollFrame, geometry, start);
      worst = Math.max(worst, commits);
    }
    expect(worst).toBeLessThanOrEqual(2);
  });

  it("the pre-fix order loops — the control proves the alarm is real", () => {
    let loops = 0;
    for (const start of cases()) {
      const { commits } = runFrame(planBeforeFix, geometry, start);
      if (commits === Infinity) loops += 1;
    }
    expect(loops).toBeGreaterThan(0);
  });

  it("converges across frames as the mounted unit's measurement lands", () => {
    // Between tasks the ResizeObserver measures the window that is mounted —
    // including the unit whose estimate the last move used — and the scroll
    // event of the write re-syncs the window in the rAF. The pair must settle:
    // two frames with the same state and nothing left to measure.
    for (const start of cases()) {
      const measured = measuredHeights();
      let geometryNow = geometryOf(measured);
      let state = start;
      let stable = 0;
      for (let frame = 0; frame < 10; frame += 1) {
        const previous = state;
        const result = runFrame(planScrollFrame, geometryNow, state);
        expect(result.commits).toBeLessThanOrEqual(2);
        state = result.state;
        // The scroll event of the frame's write re-syncs the window in the rAF.
        const synced = {
          ...state,
          ...visibleUnitRange(geometryNow, state.scrollTop - PAD_TOP, VIEWPORT),
        };
        let measuredNow = false;
        for (let u = synced.first; u <= synced.last; u += 1) {
          if (!measured.has(unitKey(UNITS[u]!))) {
            measured.set(unitKey(UNITS[u]!), REAL[u]);
            measuredNow = true;
          }
        }
        const unchanged =
          !measuredNow &&
          synced.scrollTop === previous.scrollTop &&
          synced.first === previous.first &&
          synced.last === previous.last &&
          synced.restore === previous.restore;
        if (unchanged) {
          stable += 1;
          if (stable === 2) break;
        } else {
          stable = 0;
        }
        state = synced;
        if (measuredNow) geometryNow = geometryOf(measured);
      }
      expect(stable).toBe(2);
    }
  });
});
