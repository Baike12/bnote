/**
 * The line diff behind an edit card: the tool's own `old_string` /
 * `new_string` (or a Write's before/after) turned into the rows ZCode draws —
 * a single line-number gutter, removed rows above added rows, unchanged
 * context around the change.
 *
 * Pure and guarded: a card can carry two large strings (a 2,000-line rewrite),
 * and the matrix below is O(before × after). Past the guard the pair degrades
 * to "the whole old block removed, the whole new block added", which is what
 * the edit means anyway and costs nothing to compute.
 */

/** The line numbers a row shows: only one of `before` / `after` is set per side. */
export interface DiffLine {
  kind: "context" | "add" | "remove";
  /** 1-based line number in the old text (null for an added row). */
  oldLine: number | null;
  /** 1-based line number in the new text (null for a removed row). */
  newLine: number | null;
  text: string;
}

/** Rows of unchanged context kept on each side of a hunk (ZCode's gutter). */
export const DIFF_CONTEXT = 3;

/** Above this many cells the matrix is skipped and the edit reads as a rewrite. */
const MAX_MATRIX_CELLS = 250_000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** One row of the full edit script, before the context is trimmed. */
type Op = { kind: DiffLine["kind"]; text: string };

/**
 * The edit script of two line lists (LCS), or the rewrite fallback when the
 * pair is too large for the matrix.
 */
function editScript(before: string[], after: string[]): Op[] {
  const n = before.length;
  const m = after.length;
  const rewrite = (): Op[] => [
    ...before.map((text) => ({ kind: "remove" as const, text })),
    ...after.map((text) => ({ kind: "add" as const, text })),
  ];
  if (n === 0) return after.map((text) => ({ kind: "add", text }));
  if (m === 0) return before.map((text) => ({ kind: "remove", text }));
  if ((n + 1) * (m + 1) > MAX_MATRIX_CELLS) return rewrite();

  // lengths[i][j] = LCS length of before[i..] and after[j..].
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i * width + j] =
        before[i] === after[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ kind: "context", text: before[i] });
      i++;
      j++;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      ops.push({ kind: "remove", text: before[i] });
      i++;
    } else {
      ops.push({ kind: "add", text: after[j] });
      j++;
    }
  }
  while (i < n) ops.push({ kind: "remove", text: before[i++] });
  while (j < m) ops.push({ kind: "add", text: after[j++] });
  return ops;
}

/**
 * The diff rows to draw. Context is trimmed to `context` rows around every
 * change, so a one-line edit in a 500-line file still reads as a one-line
 * change; with no change at all the result is empty (the card then has nothing
 * to expand).
 */
export function lineDiff(before: string, after: string, context = DIFF_CONTEXT): DiffLine[] {
  const ops = editScript(splitLines(before), splitLines(after));
  const changed = ops.map((op) => op.kind !== "context");
  if (!changed.some(Boolean)) return [];

  // Which rows survive: every change plus `context` rows on each side.
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let index = 0; index < ops.length; index++) {
    if (!changed[index]) continue;
    for (
      let k = Math.max(0, index - context);
      k <= Math.min(ops.length - 1, index + context);
      k++
    ) {
      keep[k] = true;
    }
  }

  const rows: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];
    const row: DiffLine =
      op.kind === "context"
        ? { kind: "context", oldLine: oldLine++, newLine: newLine++, text: op.text }
        : op.kind === "remove"
          ? { kind: "remove", oldLine: oldLine++, newLine: null, text: op.text }
          : { kind: "add", oldLine: null, newLine: newLine++, text: op.text };
    if (keep[index]) rows.push(row);
  }
  return rows;
}

/** The +N/−N counts a card shows: added and removed rows of the full script. */
export function diffCounts(before: string, after: string): { added: number; removed: number } {
  const rows = lineDiff(before, after, 0);
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "add") added++;
    else if (row.kind === "remove") removed++;
  }
  return { added, removed };
}
