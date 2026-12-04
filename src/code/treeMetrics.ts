/**
 * The file tree's row grid.
 *
 * The tree is virtualized by row (FileTree.tsx): the spacer height, the scroll
 * window and the reveal scroll are all `rowHeight × n` pixels. The row's
 * height is also set by CSS, and the two must agree exactly — a 1px difference
 * makes the list drift further and further as it scrolls. This module is the
 * one place that turns the code pane's font size into that number; the
 * component writes it to `--code-tree-row-h` and does its arithmetic with the
 * same value, so the pixels and the math cannot separate.
 */
import { CODE_FONT_DEFAULT, normalizeCodeFontSize } from "./fontSize";

/** The row height designed for the default font size: 22px around a 12.5px label. */
const ROW_HEIGHT_AT_DEFAULT = 22;

/**
 * The row height for a code font size.
 *
 * The row scales with the label: a fixed 22px row stayed behind when the font
 * grew (the text clipped against the row edges) and left dead space when it
 * shrank. At the smallest supported font (10px) the 18px row still holds the
 * 14px icon.
 */
export function treeRowHeight(fontSize: number): number {
  return Math.round((normalizeCodeFontSize(fontSize) * ROW_HEIGHT_AT_DEFAULT) / CODE_FONT_DEFAULT);
}

/**
 * The scrollTop that keeps the row at the viewport top where it was when the
 * row grid changes height.
 *
 * Without it a font change re-flows every row but leaves scrollTop in pixels:
 * the reader jumps to whatever file now sits at that offset. Mapping the
 * distance past the top padding through the two row heights preserves the row
 * index (and the fractional position inside it); outside the rows (in the top
 * padding) the offset is clamped, not extrapolated below zero.
 */
export function treeScrollTopForRow(
  scrollTop: number,
  fromRowHeight: number,
  toRowHeight: number,
  pad: number,
): number {
  if (fromRowHeight <= 0 || fromRowHeight === toRowHeight) return Math.max(0, scrollTop);
  const offset = scrollTop - pad;
  if (offset <= 0) return Math.max(0, scrollTop);
  return pad + (offset * toRowHeight) / fromRowHeight;
}
