/**
 * Scheduled focus: the only automatic start path.
 *
 * The scheduler owns a **self-rescheduling tick**, not an interval: after the
 * machine slept or the webview was throttled, the chain wakes up and reads the
 * wall clock, so a tick that lands late still sees the block it belongs to
 * instead of firing a burst of stale beats.
 *
 * The rules are deliberately small:
 *
 * - Every hour focuses unless the plan marks it as rest, and each of its
 *   cycles can start a stretch in its 50-minute focus window; the end comes
 *   from the cycle itself (see `schedule.ts`), so even a start observed
 *   thirty minutes late ends at :50 and the rest of the window stays
 *   unlocked.
 * - A cycle is observed **once**. A running stretch (manual or scheduled)
 *   already is the focus for that cycle, a failed start leaves its toast as
 *   the evidence instead of retrying every second, and an hour the user
 *   exited through the settings page never starts again.
 * - The store stays the single writer: this module calls `startScheduled`
 *   for a start and `syncNow` for the display clock, never touching the timer
 *   or the native locks itself.
 * - During a break the status bar counts down to the next block; this 1 s
 *   tick is the plan's observer, so it refreshes the display clock instead of
 *   the store keeping a chain alive all day.
 */

import { blockId, breakBlockAt, cycleId, focusBlockAt } from "./schedule";
import { isActive, isExpired } from "./timer";
import { useFocusStore } from "./store";

/** Half a second would be noise for an hour-aligned trigger; one second is prompt enough. */
const TICK_MS = 1000;

let tickHandle: ReturnType<typeof setTimeout> | null = null;
let generation = 0;

/** Block ids observed in this process, so one block cannot start two stretches. */
const handled = new Set<string>();

/**
 * Starts the scheduler. The returned function stops this generation; a newer
 * install supersedes an older one (StrictMode mounts effects twice), and a
 * superseded generation can never schedule another tick.
 */
export function installFocusScheduler(): () => void {
  generation += 1;
  const mine = generation;
  if (tickHandle !== null) clearTimeout(tickHandle);
  handled.clear();

  const loop = () => {
    if (mine !== generation) return;
    tickHandle = null;
    const now = Date.now();
    const state = useFocusStore.getState();
    const block = focusBlockAt(state.schedule, now);
    if (block !== null) {
      // Ids are day-scoped: yesterday's observations can never match today's
      // cycle and would only grow this set for the lifetime of the process.
      for (const id of handled) {
        if (!id.startsWith(`${block.cell.day}:`)) handled.delete(id);
      }
      const id = cycleId(block);
      // The exit is hour-grained: leaving early covers both cycles.
      if (blockId(block.cell) !== state.exitedBlock && !handled.has(id)) {
        const timer = state.timer;
        const running = isActive(timer) && !isExpired(timer, now);
        if (running) {
          // A running stretch is this cycle's focus; do not queue a late start.
          handled.add(id);
        } else if (!isActive(timer)) {
          handled.add(id);
          // The store reports a refused start through a toast; a floating
          // promise here is intentional (the tick must not wait for the locks).
          void useFocusStore.getState().startScheduled(block.end);
        }
        // Active but already expired: the store's expiry tick has not folded it
        // back to idle yet. It is not this cycle's focus anymore, so leave the
        // cycle unobserved and decide on the next tick.
      }
    } else {
      // The break at the end of a block: the status bar counts it down. The
      // store has no tick of its own outside a stretch, so this observer
      // refreshes the display clock; from there the store's chain keeps it
      // going.
      const brk = breakBlockAt(state.schedule, now);
      if (brk !== null && blockId(brk.cell) !== state.exitedBlock) state.syncNow();
    }
    tickHandle = setTimeout(loop, TICK_MS);
  };

  tickHandle = setTimeout(loop, TICK_MS);

  return () => {
    if (mine !== generation) return;
    generation += 1;
    if (tickHandle !== null) clearTimeout(tickHandle);
    tickHandle = null;
    handled.clear();
  };
}
