/**
 * Pure model of the focus plan: **focus by default, rest by exception**.
 *
 * The plan used to be the opposite shape - only the cells saved into it were
 * focused, and saving was append-only, so a saved cell could never be taken
 * back. Both are inverted: an hour without a mark focuses, and the settings
 * page writes the two visible days as one selection, so a mark is cancelled by
 * writing a selection without it. Since a rest hour is a way out of the focus
 * contract, the store charges one written reason per hour added (see
 * `restHour`) and edits exactly one cell at a time; taking a mark back only
 * adds focus and is free.
 *
 * One block is one local hour and holds whole pomodoro cycles: focus the
 * first 50 minutes, then 10 minutes with the lock off. Only the focus stretch
 * of a cycle is a focus window, so a rest hour and the breaks both report no
 * window.
 *
 * Dates are local (`YYYY-MM-DD`) and every row is derived from the wall clock
 * through `new Date(y, m, d)` instead of millisecond arithmetic: the window
 * crosses DST switches, and adding 24h to a timestamp would land on the wrong
 * hour (and on the wrong day at the far end of the year).
 */

/** Rows of the grid: today plus the next local date. */
export const WINDOW_DAYS = 2;

/** Columns of the grid: one block per hour of the day. */
export const HOURS_PER_DAY = 24;

/** A block is one hour. */
export const BLOCK_MINUTES = 60;

/** The focus stretch of a cycle (the pomodoro length). */
export const BLOCK_FOCUS_MINUTES = 50;

/** The break after a focus stretch: the lock is off. */
export const BLOCK_BREAK_MINUTES = 10;

/** One pomodoro: the focus stretch plus the break after it. */
export const CYCLE_MINUTES = BLOCK_FOCUS_MINUTES + BLOCK_BREAK_MINUTES;

/**
 * Cycles in one block. The hour stays the grid's unit (one cell per hour) and
 * holds whole cycles, so the last break ends on the hour — exactly what the
 * grid column promises.
 */
export const CYCLES_PER_HOUR = BLOCK_MINUTES / CYCLE_MINUTES;

/** A local date `YYYY-MM-DD`. */
export type DayKey = string;

export interface FocusSchedule {
  /** Local date → the hours that do **not** focus (rest exceptions), ascending. */
  rest: Record<DayKey, number[]>;
}

export interface GridCell {
  day: DayKey;
  hour: number;
}

/** One cycle of a non-rest hour: the focus window and the break after it. */
export interface FocusBlock {
  cell: GridCell;
  /** Which cycle of the hour (0 … `CYCLES_PER_HOUR` - 1). */
  cycle: number;
  /** Epoch ms of the cycle's start (the focus window's start). */
  start: number;
  /** Epoch ms of the focus window's end (`start` + 50 minutes). */
  end: number;
  /** Epoch ms of the cycle's end: the break ends and the next cycle starts. */
  cycleEnd: number;
}

export function emptySchedule(): FocusSchedule {
  return { rest: {} };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** The local date of an instant. */
export function dayKey(date: Date): DayKey {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * The local midnight of a date key. `null` when the key is not a real
 * `YYYY-MM-DD` date ("2026-02-31" fails the round trip).
 */
export function dayDate(key: DayKey): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date;
}

/** The two rows shown today: the local date of `now` plus the next one. */
export function windowDays(now: Date): DayKey[] {
  const first = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days: DayKey[] = [];
  for (let i = 0; i < WINDOW_DAYS; i++) {
    days.push(dayKey(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i)));
  }
  return days;
}

/**
 * Read a persisted plan. Every malformed entry is dropped instead of escaped
 * into the grid: hand-edited configs and configs from a future shape must not
 * produce hours the 24-column grid cannot address.
 */
export function normalizeSchedule(raw: unknown): FocusSchedule {
  if (typeof raw !== "object" || raw === null) return emptySchedule();
  const restRaw = (raw as { rest?: unknown }).rest;
  if (typeof restRaw !== "object" || restRaw === null || Array.isArray(restRaw)) {
    return emptySchedule();
  }
  const rest: Record<DayKey, number[]> = {};
  for (const [key, value] of Object.entries(restRaw)) {
    if (dayDate(key) === null || !Array.isArray(value)) continue;
    const hours = [
      ...new Set(
        value.filter(
          (v): v is number =>
            typeof v === "number" && Number.isInteger(v) && v >= 0 && v < HOURS_PER_DAY,
        ),
      ),
    ].sort((a, b) => a - b);
    if (hours.length > 0) rest[key] = hours;
  }
  return { rest };
}

/**
 * Drop days before `today`: the grid cannot address them any more, and keeping
 * them would grow the config for the lifetime of the plan. Days keep their
 * `YYYY-MM-DD` lexicographic order.
 */
export function pruneBefore(schedule: FocusSchedule, today: DayKey): FocusSchedule {
  let dropped = false;
  const rest: Record<DayKey, number[]> = {};
  for (const [day, hours] of Object.entries(schedule.rest)) {
    if (day < today) {
      dropped = true;
      continue;
    }
    rest[day] = hours;
  }
  return dropped ? { rest } : schedule;
}

export function restHoursFor(schedule: FocusSchedule, day: DayKey): readonly number[] {
  return schedule.rest[day] ?? [];
}

export function isRestHour(schedule: FocusSchedule, day: DayKey, hour: number): boolean {
  return restHoursFor(schedule, day).includes(hour);
}

/**
 * The selection **replaces** the two visible days, and every other day before
 * them is dropped. Cancelling a rest hour is therefore writing a selection
 * without it - there is no separate removal path that could disagree with the
 * grid. `setRestHour` is the one-cell edit built on it.
 *
 * Returns the same schedule object when the selection did not change anything,
 * so a no-op save does not rewrite the config.
 */
export function applyRestSelection(
  schedule: FocusSchedule,
  days: readonly DayKey[],
  selection: readonly GridCell[],
): { schedule: FocusSchedule; rest: number } {
  const first = days[0];
  if (first === undefined) return { schedule, rest: 0 };
  const next: Record<DayKey, Set<number>> = {};
  for (const cell of selection) {
    if (!days.includes(cell.day) || dayDate(cell.day) === null) continue;
    if (!Number.isInteger(cell.hour) || cell.hour < 0 || cell.hour >= HOURS_PER_DAY) continue;
    (next[cell.day] ??= new Set<number>()).add(cell.hour);
  }
  const rest: Record<DayKey, number[]> = {};
  for (const [day, hours] of Object.entries(schedule.rest)) {
    if (day < first || days.includes(day)) continue;
    rest[day] = hours;
  }
  let count = 0;
  for (const day of days) {
    const hours = next[day];
    if (!hours || hours.size === 0) continue;
    rest[day] = [...hours].sort((a, b) => a - b);
    count += hours.size;
  }
  if (sameRest(schedule.rest, rest)) return { schedule, rest: count };
  return { schedule: { rest }, rest: count };
}

/**
 * One cell's write: the plan has exactly two edits, "this hour rests" and
 * "this hour focuses again". Both are expressed as the visible days' selection
 * and go through `applyRestSelection`, so the one-slot write and a whole-grid
 * write can never disagree about what the plan holds.
 */
export function setRestHour(
  schedule: FocusSchedule,
  days: readonly DayKey[],
  cell: GridCell,
  rest: boolean,
): { schedule: FocusSchedule; rest: number } {
  const selection: GridCell[] = [];
  for (const day of days) {
    for (const hour of restHoursFor(schedule, day)) {
      if (day === cell.day && hour === cell.hour) continue;
      selection.push({ day, hour });
    }
  }
  if (rest) selection.push(cell);
  return applyRestSelection(schedule, days, selection);
}

function sameRest(a: Record<DayKey, number[]>, b: Record<DayKey, number[]>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => {
    const left = a[key];
    const right = b[key];
    return (
      right !== undefined && left.length === right.length && left.every((h, i) => h === right[i])
    );
  });
}

/** The hour's start as an epoch timestamp, or null for an impossible date. */
export function blockStart(day: DayKey, hour: number): number | null {
  const date = dayDate(day);
  if (date === null) return null;
  if (!Number.isInteger(hour) || hour < 0 || hour >= HOURS_PER_DAY) return null;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour).getTime();
}

/** The identity of an hour across restarts and scheduler ticks. */
export function blockId(cell: GridCell): string {
  return `${cell.day}:${cell.hour}`;
}

/**
 * The identity of one cycle. The scheduler observes a cycle once; the exit is
 * still hour-grained (`blockId`), so leaving early covers every cycle of the
 * hour.
 */
export function cycleId(block: FocusBlock): string {
  return `${blockId(block.cell)}:${block.cycle}`;
}

/** The cycle `now` falls into, or null for a rest hour. */
function cycleBlockAt(schedule: FocusSchedule, now: number): FocusBlock | null {
  const at = new Date(now);
  const day = dayKey(at);
  const hour = at.getHours();
  if (isRestHour(schedule, day, hour)) return null;
  const hourStart = blockStart(day, hour);
  if (hourStart === null) return null;
  const cycle = Math.floor((now - hourStart) / (CYCLE_MINUTES * 60_000));
  if (cycle < 0 || cycle >= CYCLES_PER_HOUR) return null;
  const start = hourStart + cycle * CYCLE_MINUTES * 60_000;
  return {
    cell: { day, hour },
    cycle,
    start,
    end: start + BLOCK_FOCUS_MINUTES * 60_000,
    cycleEnd: start + CYCLE_MINUTES * 60_000,
  };
}

/**
 * The focus window of `now`, or null outside one. Every hour focuses unless it
 * was marked as rest, so a plain clock with an empty plan focuses all day.
 */
export function focusBlockAt(schedule: FocusSchedule, now: number): FocusBlock | null {
  const block = cycleBlockAt(schedule, now);
  return block !== null && now < block.end ? block : null;
}

/**
 * The break of `now`, or null when it is inside a focus window (or in a rest
 * hour). The status bar counts it down to `cycleEnd`.
 */
export function breakBlockAt(schedule: FocusSchedule, now: number): FocusBlock | null {
  const block = cycleBlockAt(schedule, now);
  return block !== null && now >= block.end ? block : null;
}
