/**
 * How the composer footnote fits its row when the panel is too narrow: the
 * readout items are ordered left to right, and the prefix that does not fit
 * collapses into a single overflow ("…") trigger. The trailing send/stop
 * control never collapses — it is the row's primary action.
 */
export interface MetaFitSpec {
  /** Natural width of each collapsible item, in row order (left to right). */
  widths: readonly number[];
  /** Width of the meta row (the flex: 1 box). */
  available: number;
  /** Gap between adjacent children of the row. */
  gap: number;
  /** Width of the overflow trigger that replaces the collapsed prefix. */
  overflowWidth: number;
  /** Width of the fixed trailing control (send/stop). */
  tailWidth: number;
}

/** Number of leading items that must collapse so the row fits `available`. */
export function collapsedCount({
  widths,
  available,
  gap,
  overflowWidth,
  tailWidth,
}: MetaFitSpec): number {
  // Unmeasured (jsdom, display: none): leave the row untouched.
  if (!(available > 0)) return 0;
  const n = widths.length;
  const widthOf = (index: number): number => {
    const width = widths[index] ?? 0;
    return Number.isFinite(width) ? Math.max(0, width) : 0;
  };
  for (let hidden = 0; hidden <= n; hidden += 1) {
    // The row holds the visible suffix, the overflow trigger once anything
    // collapsed, and the fixed tail, with one gap between adjacent children.
    let total = tailWidth;
    let children = 1;
    if (hidden > 0) {
      total += overflowWidth;
      children += 1;
    }
    for (let i = hidden; i < n; i += 1) {
      total += widthOf(i);
      children += 1;
    }
    total += gap * (children - 1);
    if (total <= available) return hidden;
  }
  return n;
}
