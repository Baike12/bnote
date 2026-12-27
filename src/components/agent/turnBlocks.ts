/**
 * The rendered blocks of an assistant turn and their bounded-folding rules.
 *
 * Kept beside the turn model (rather than inside it) so the turn's data
 * contract and its view projection each stay a small module.
 */
import type { Turn, TurnStep } from "./model";

/**
 * One rendered block of a turn: a collapsible work run (thinking and tool
 * calls, in stream order), or an assistant text message drawn outside it.
 *
 * Visibility is decided by kind, never by position: every text stretch is its
 * own visible message and only thinking/tool rows fold. Inferring the answer
 * as "the turn's last text" broke whenever the model wrote prose and then
 * continued in the same turn (a housekeeping TodoWrite call, a Stop hook, the
 * todo gate, a background wake): the answer was reclassified as narration and
 * disappeared into the collapsed work section, leaving only the trailing note.
 */
export type TurnBlock =
  | {
      kind: "work";
      /** Index of the first step in `Turn.steps`, scoping step disclosure keys. */
      start: number;
      steps: TurnStep[];
    }
  | { kind: "text"; start: number; end: number };

/**
 * Most steps one work fold holds. A long tool-driven turn keeps one fold per
 * run of bounded steps instead of a single fold holding every round: an open
 * fold mounts its rows, and a folded run must not stand between a 95-step turn
 * and an unbounded subtree (see the 2026-12-27 freeze in docs/TESTING.md).
 */
export const WORK_BLOCK_MAX_STEPS = 8;

/** Number of blocks `turnBlocks` produces: each text stretch plus each bounded work run. */
export function turnBlockCount(turn: Turn): number {
  let blocks = 0;
  let run = 0;
  for (const step of turn.steps) {
    if (step.kind === "text") {
      if (run > 0) {
        blocks += Math.ceil(run / WORK_BLOCK_MAX_STEPS);
        run = 0;
      }
      blocks += 1;
    } else {
      run += 1;
    }
  }
  if (run > 0) blocks += Math.ceil(run / WORK_BLOCK_MAX_STEPS);
  return blocks;
}

/**
 * Split the turn into its work folds and the visible text messages between
 * them. A run of thinking/tool steps is folded in bounded chunks of
 * WORK_BLOCK_MAX_STEPS steps, so one fold holds a screenful of rows at most.
 */
export function turnBlocks(turn: Turn): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  let work: Extract<TurnBlock, { kind: "work" }> | null = null;
  for (let i = 0; i < turn.steps.length; i++) {
    const step = turn.steps[i];
    if (!step) continue;
    if (step.kind === "text") {
      work = null;
      blocks.push({ kind: "text", start: step.start, end: step.end });
      continue;
    }
    if (!work || work.steps.length >= WORK_BLOCK_MAX_STEPS) {
      work = { kind: "work", start: i, steps: [] };
      blocks.push(work);
    }
    work.steps.push(step);
  }
  return blocks;
}
