/**
 * The rendered blocks of an assistant turn: its collapsible work runs and the
 * visible assistant text stretches between them.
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

/** Number of blocks `turnBlocks` produces: each text stretch plus each work run. */
export function turnBlockCount(turn: Turn): number {
  let blocks = 0;
  let inWork = false;
  for (const step of turn.steps) {
    if (step.kind === "text") {
      blocks += 1;
      inWork = false;
    } else if (!inWork) {
      blocks += 1;
      inWork = true;
    }
  }
  return blocks;
}

/**
 * Split the turn into its work folds and the visible text messages between
 * them. All consecutive thinking/tool steps form one fold: a turn's whole
 * intermediate work is one summary line the reader opens once, never a stack
 * of per-chunk folds. A long run stays cheap while folded because the fold's
 * body is built only while open (see `TurnWork`); virtual units slice at the
 * block boundaries between text stretches and runs.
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
    if (!work) {
      work = { kind: "work", start: i, steps: [] };
      blocks.push(work);
    }
    work.steps.push(step);
  }
  return blocks;
}
