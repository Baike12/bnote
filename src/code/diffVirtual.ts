/**
 * The virtual layout of the diff pane.
 *
 * A patch is read top to bottom in one scroll container, and a change set can
 * hold thousands of lines (a regenerated lockfile alone is 1,500). Rendering
 * every line as DOM made a width drag re-wrap the whole document on every
 * frame — tens of thousands of nodes laid out per pointer move, and the main
 * thread stalled for the rest of the app with it.
 *
 * The pane therefore keeps the same model the file tree already uses: a
 * flattened row list with offsets, and a window of rows around the viewport
 * that is the only part mounted. Unlike the tree, diff rows wrap long lines, so
 * their height depends on the available width: the layout takes measured
 * heights when a row has been on screen and falls back to a per-kind estimate
 * otherwise.
 *
 * Everything here is pure arithmetic over plain data so the geometry (offsets,
 * window, scroll anchor) is unit-tested apart from the DOM.
 */
import type { FileChange } from "./changes";
import { alignHunk, type DiffHunk, type DiffLine, type DiffRow as DiffPair } from "./diff";
import type { ParsedDiff } from "./diff";
import { normalizeCodeFontSize } from "./fontSize";

/** The row's kind and content. `header` rows are owned by their group wrapper; the rest are body rows. */
export type DiffVirtualRow =
  | { kind: "header"; key: string; path: string }
  | { kind: "hunk"; key: string; label: string }
  | { kind: "line"; key: string; line: DiffLine }
  | { kind: "pair"; key: string; row: DiffPair }
  | { kind: "message"; key: string; tone: "empty"; reason: DiffMessageReason }
  | { kind: "message"; key: string; tone: "error"; text: string };

export type DiffMessageReason = "loading" | "no-text-diff" | "binary-or-large";

/** One changed file and the rows of its patch (none when folded). */
export interface DiffGroup {
  path: string;
  open: boolean;
  change: FileChange;
  header: DiffVirtualRow & { kind: "header" };
  body: DiffVirtualRow[];
}

/** The parsed state of one file's patch, as the pane consumes it. */
export interface DiffPatchSnapshot {
  /** Identity of the parsed content; advances whenever the text changes. */
  id: number;
  loading: boolean;
  error: string | null;
  parsed: ParsedDiff | null;
  stats: { added: number; removed: number } | null;
}

/** The fixed row height of the file header in CSS (`.code-change-head`). */
export const DIFF_HEADER_HEIGHT = 28;
const DIFF_LINE_HEIGHT = 1.5;
const DIFF_HUNK_FONT_SCALE = 0.88;
const DIFF_HUNK_PADDING_Y = 6;
const DIFF_MESSAGE_HEIGHT = 50;
/** Advance of one monospace glyph as a fraction of the font size (Iosevka/SF Mono/Menlo ≈ 0.6). */
const DIFF_MONO_ADVANCE_RATIO = 0.6;
/** `padding-right` of `.code-diff-text`. */
const DIFF_TEXT_PADDING_PX = 12;
/** Width of the two line-number columns plus the sign column, in em. */
const DIFF_UNIFIED_GUTTER_EM = 3.4 * 2 + 1.12;
/** Width of one line-number column in the side-by-side layout, in em. */
const DIFF_PAIR_GUTTER_EM = 3.4;
const DIFF_TAB_COLUMNS = 8;

/** The `@@ -a,b +c,d @@ section` caption of a hunk. */
export function hunkLabel(hunk: DiffHunk): string {
  const head = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
  return hunk.section ? `${head} ${hunk.section}` : head;
}

/**
 * One changed file flattened into rows.
 *
 * Row keys carry the patch id, so a reloaded patch's measured heights never
 * leak onto its changed content; the header key does not, because the header
 * row is the same height for the file's whole lifetime.
 */
export function buildDiffGroup(
  change: FileChange,
  open: boolean,
  snapshot: DiffPatchSnapshot | null,
  sideBySide: boolean,
): DiffGroup {
  const header = { kind: "header" as const, key: `${change.path}\u0000head`, path: change.path };
  const body: DiffVirtualRow[] = [];
  if (open) {
    if (snapshot?.error) {
      body.push({
        kind: "message",
        key: `${change.path}\u0000${snapshot.id}\u0000error`,
        tone: "error",
        text: snapshot.error,
      });
    } else if (!snapshot?.parsed) {
      body.push({
        kind: "message",
        key: `${change.path}\u0000loading`,
        tone: "empty",
        reason: "loading",
      });
    } else {
      const hunks = snapshot.parsed.files.flatMap((file) => file.hunks);
      if (hunks.length === 0) {
        const stats = snapshot.stats;
        const unchanged = (stats?.added ?? 0) === 0 && (stats?.removed ?? 0) === 0;
        body.push({
          kind: "message",
          key: `${change.path}\u0000${snapshot.id}\u0000empty`,
          tone: "empty",
          reason: unchanged ? "no-text-diff" : "binary-or-large",
        });
      } else {
        const base = `${change.path}\u0000${snapshot.id}`;
        hunks.forEach((hunk, hunkIndex) => {
          body.push({
            kind: "hunk",
            key: `${base}\u0000h${hunkIndex}`,
            label: hunkLabel(hunk),
          });
          if (sideBySide) {
            alignHunk(hunk).forEach((row, rowIndex) => {
              body.push({
                kind: "pair",
                key: `${base}\u0000p${hunkIndex}:${rowIndex}`,
                row,
              });
            });
          } else {
            hunk.lines.forEach((line, lineIndex) => {
              body.push({
                kind: "line",
                key: `${base}\u0000l${hunkIndex}:${lineIndex}`,
                line,
              });
            });
          }
        });
      }
    }
  }
  return { path: change.path, open, change, header, body };
}

/** The base metrics the height estimates derive from (all in px). */
export interface DiffRowMetrics {
  fontSize: number;
  lineHeight: number;
  hunkHeight: number;
  charWidth: number;
}

/** The row metrics for a code font size, clamped and snapped like the CSS variable. */
export function diffRowMetrics(fontSize: number): DiffRowMetrics {
  const size = normalizeCodeFontSize(fontSize);
  return {
    fontSize: size,
    lineHeight: size * DIFF_LINE_HEIGHT,
    hunkHeight: Math.round(size * DIFF_HUNK_FONT_SCALE * DIFF_LINE_HEIGHT + DIFF_HUNK_PADDING_Y),
    charWidth: size * DIFF_MONO_ADVANCE_RATIO,
  };
}

/** A rough East Asian wide / fullwidth / emoji test, for column counting only. */
function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/** Monospace column count of a diff line (wide glyphs count two, tabs advance to the next stop). */
export function textColumns(text: string): number {
  let columns = 0;
  for (const char of text) {
    if (char === "\t") {
      columns = Math.ceil((columns + 1) / DIFF_TAB_COLUMNS) * DIFF_TAB_COLUMNS;
    } else {
      const code = char.codePointAt(0);
      columns += code !== undefined && isWideCodePoint(code) ? 2 : 1;
    }
  }
  return columns;
}

function wrappedLinesForColumns(
  columns: number,
  availableWidth: number,
  charWidth: number,
): number {
  if (availableWidth <= 0 || charWidth <= 0 || columns === 0) return 1;
  return Math.max(1, Math.ceil((columns * charWidth) / availableWidth));
}

/**
 * The height a row gets before it has been measured.
 *
 * For a line row the estimate accounts for wrapping against the pane width
 * (monospace columns ÷ columns per line): an offscreen wrapped line is then
 * close to its real height, so the scroll height — and dragging the scrollbar
 * to the bottom — lands where the content actually ends. The first measurement
 * replaces the estimate with the DOM's exact height.
 */
export function estimateDiffRowHeight(
  row: DiffVirtualRow,
  metrics: DiffRowMetrics,
  width = 0,
): number {
  switch (row.kind) {
    case "header":
      return DIFF_HEADER_HEIGHT;
    case "hunk":
      return metrics.hunkHeight;
    case "line": {
      if (width <= 0) return metrics.lineHeight;
      const available = width - metrics.fontSize * DIFF_UNIFIED_GUTTER_EM - DIFF_TEXT_PADDING_PX;
      const lines = wrappedLinesForColumns(
        textColumns(row.line.text),
        available,
        metrics.charWidth,
      );
      return lines * metrics.lineHeight;
    }
    case "pair": {
      if (width <= 0) return metrics.lineHeight;
      const available = width / 2 - metrics.fontSize * DIFF_PAIR_GUTTER_EM - DIFF_TEXT_PADDING_PX;
      const columns = Math.max(
        textColumns(row.row.left?.text ?? ""),
        textColumns(row.row.right?.text ?? ""),
      );
      return wrappedLinesForColumns(columns, available, metrics.charWidth) * metrics.lineHeight;
    }
    case "message":
      return DIFF_MESSAGE_HEIGHT;
  }
}

/** One flattened row with its content and stable identity; geometry lives in the layout arrays. */
export interface DiffRowEntry {
  row: DiffVirtualRow;
  groupIndex: number;
  /** 0 for the group header, 1+ for its body rows. */
  indexInGroup: number;
  /** Monospace columns of the widest line text, precomputed for wrap estimates. */
  columns: number;
}

/**
 * The flat row model of a change set, compiled once when the groups' content
 * changes — never per resize frame or per scroll.
 *
 * The row order, the key index and each line's column count are constants of
 * the content. Keeping them out of the layout lets a width drag recompute
 * every offset with plain typed arrays and arithmetic only.
 */
export interface DiffRowIndex {
  groups: readonly DiffGroup[];
  rows: DiffRowEntry[];
  /** Flat row index where each group starts; `groupStarts[groups.length]` is the row count. */
  groupStarts: number[];
  rowIndexByKey: ReadonlyMap<string, number>;
}

function rowColumns(row: DiffVirtualRow): number {
  if (row.kind === "line") return textColumns(row.line.text);
  if (row.kind === "pair") {
    return Math.max(textColumns(row.row.left?.text ?? ""), textColumns(row.row.right?.text ?? ""));
  }
  return 0;
}

/** Compile the group list into the flat row model (see `DiffRowIndex`). */
export function compileDiffRows(groups: readonly DiffGroup[]): DiffRowIndex {
  const rows: DiffRowEntry[] = [];
  const groupStarts: number[] = [];
  const rowIndexByKey = new Map<string, number>();
  groups.forEach((group, groupIndex) => {
    groupStarts.push(rows.length);
    const push = (row: DiffVirtualRow, indexInGroup: number) => {
      rowIndexByKey.set(row.key, rows.length);
      rows.push({ row, groupIndex, indexInGroup, columns: rowColumns(row) });
    };
    push(group.header, 0);
    for (let i = 0; i < group.body.length; i += 1) push(group.body[i], i + 1);
  });
  groupStarts.push(rows.length);
  return { groups, rows, groupStarts, rowIndexByKey };
}

/** One group's geometry; its sticky header is `[top, bodyTop)` and its body starts at `bodyTop`. */
export interface DiffLayoutGroup {
  group: DiffGroup;
  top: number;
  height: number;
  headerHeight: number;
  bodyTop: number;
  bodyHeight: number;
  /** Index of the header row in `DiffRowIndex.rows`. */
  firstRow: number;
  rowCount: number;
}

/**
 * The whole pane's geometry: per-row tops/heights in parallel arrays (row `i`
 * is `layout.index.rows[i]`) plus the group spans and the total scroll height.
 */
export interface DiffLayout {
  index: DiffRowIndex;
  tops: Float64Array;
  heights: Float64Array;
  groups: DiffLayoutGroup[];
  totalHeight: number;
  rowIndexByKey: ReadonlyMap<string, number>;
}

function estimateEntryHeight(entry: DiffRowEntry, metrics: DiffRowMetrics, width: number): number {
  switch (entry.row.kind) {
    case "header":
      return DIFF_HEADER_HEIGHT;
    case "hunk":
      return metrics.hunkHeight;
    case "message":
      return DIFF_MESSAGE_HEIGHT;
    case "line": {
      if (width <= 0) return metrics.lineHeight;
      const available = width - metrics.fontSize * DIFF_UNIFIED_GUTTER_EM - DIFF_TEXT_PADDING_PX;
      return (
        wrappedLinesForColumns(entry.columns, available, metrics.charWidth) * metrics.lineHeight
      );
    }
    case "pair": {
      if (width <= 0) return metrics.lineHeight;
      const available = width / 2 - metrics.fontSize * DIFF_PAIR_GUTTER_EM - DIFF_TEXT_PADDING_PX;
      return (
        wrappedLinesForColumns(entry.columns, available, metrics.charWidth) * metrics.lineHeight
      );
    }
  }
}

/**
 * Lay out the flat row model top to bottom.
 *
 * A measured height wins over the estimate; non-finite or non-positive
 * measurements (a row measured before it had layout, or after being hidden)
 * fall back to the estimate instead of corrupting every offset below. The
 * loop writes two typed arrays and reads only the measured map — a width drag
 * can afford to run it on every frame for a very large change set.
 */
export function layoutDiffRows(
  index: DiffRowIndex,
  measured: ReadonlyMap<string, number>,
  fontSize: number,
  width = 0,
): DiffLayout {
  const metrics = diffRowMetrics(fontSize);
  const count = index.rows.length;
  const tops = new Float64Array(count);
  const heights = new Float64Array(count);
  let offset = 0;
  for (let i = 0; i < count; i += 1) {
    const entry = index.rows[i];
    const stored = measured.get(entry.row.key);
    const height =
      stored !== undefined && Number.isFinite(stored) && stored > 0
        ? stored
        : estimateEntryHeight(entry, metrics, width);
    tops[i] = offset;
    heights[i] = height;
    offset += height;
  }

  const groups: DiffLayoutGroup[] = [];
  for (let groupIndex = 0; groupIndex < index.groups.length; groupIndex += 1) {
    const group = index.groups[groupIndex];
    const firstRow = index.groupStarts[groupIndex];
    const endRow = index.groupStarts[groupIndex + 1];
    const top = tops[firstRow];
    const headerHeight = heights[firstRow];
    const bodyTop = firstRow + 1 < endRow ? tops[firstRow + 1] : top + headerHeight;
    const endTop = endRow < count ? tops[endRow] : offset;
    groups.push({
      group,
      top,
      height: endTop - top,
      headerHeight,
      bodyTop,
      bodyHeight: endTop - bodyTop,
      firstRow,
      rowCount: endRow - firstRow,
    });
  }
  return { index, tops, heights, groups, totalHeight: offset, rowIndexByKey: index.rowIndexByKey };
}

/** One group to mount: its header always, and `[bodyStart, bodyEnd)` of its flat body rows. */
export interface DiffVisibleGroup {
  groupIndex: number;
  bodyStart: number;
  bodyEnd: number;
}

/**
 * The groups intersecting the viewport plus `overscan` px above and below.
 *
 * The window is computed against the clamped scroll offset: after folding a
 * row the content can shrink below the stored `scrollTop` for one frame, and
 * the last rows (where the browser clamped the view) are what the reader sees.
 * A group whose header has scrolled off but whose body is still on screen is
 * included with an empty body range only when just its header is visible; when
 * its body is visible the range covers the visible body rows and its sticky
 * header is rendered above them.
 */
export function visibleDiffWindow(
  layout: DiffLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): DiffVisibleGroup[] {
  const count = layout.tops.length;
  if (count === 0) return [];
  const viewport = Math.max(0, viewportHeight);
  const margin = Math.max(0, overscan);
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, layout.totalHeight - viewport));
  const windowTop = Math.max(0, top - margin);
  const windowBottom = top + viewport + margin;

  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.tops[mid] + layout.heights[mid] > windowTop) hi = mid;
    else lo = mid + 1;
  }
  const start = lo;

  lo = start;
  hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.tops[mid] < windowBottom) lo = mid + 1;
    else hi = mid;
  }
  const end = lo;
  if (start >= end) return [];

  const entries = layout.index.rows;
  const firstGroup = entries[start].groupIndex;
  const lastGroup = entries[end - 1].groupIndex;
  const visible: DiffVisibleGroup[] = [];
  for (let groupIndex = firstGroup; groupIndex <= lastGroup; groupIndex += 1) {
    const group = layout.groups[groupIndex];
    const bodyFirst = group.firstRow + 1;
    const bodyLast = group.firstRow + group.rowCount;
    const bodyStart = Math.min(Math.max(start, bodyFirst), bodyLast);
    const bodyEnd = Math.max(bodyStart, Math.min(end, bodyLast));
    visible.push({ groupIndex, bodyStart, bodyEnd });
  }
  return visible;
}

/** A row pinned at a viewport offset while heights above it are re-measured. */
export interface DiffAnchor {
  key: string;
  /** Viewport-relative y of the row's top when captured (`row.top - scrollTop`). */
  offset: number;
}

/** The row that owns the top edge of the viewport, with its current viewport offset. */
export function captureDiffAnchor(layout: DiffLayout, scrollTop: number): DiffAnchor | null {
  const count = layout.tops.length;
  if (count === 0) return null;
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout.tops[mid] + layout.heights[mid] > scrollTop) hi = mid;
    else lo = mid + 1;
  }
  if (lo >= count) return null;
  return { key: layout.index.rows[lo].row.key, offset: layout.tops[lo] - scrollTop };
}

/**
 * The scrollTop that keeps the anchored row at its captured viewport offset
 * under a new layout, or null when the row no longer exists (its file folded
 * or its patch changed).
 */
export function anchoredScrollTop(
  layout: DiffLayout,
  anchor: DiffAnchor,
  viewportHeight: number,
): number | null {
  const index = layout.rowIndexByKey.get(anchor.key);
  if (index === undefined) return null;
  const maxScroll = Math.max(0, layout.totalHeight - Math.max(0, viewportHeight));
  return Math.min(Math.max(layout.tops[index] - anchor.offset, 0), maxScroll);
}

/** The scroll offset of a file's header row, or null when that file is not in the layout. */
export function groupScrollTop(layout: DiffLayout, path: string): number | null {
  const group = layout.groups.find((entry) => entry.group.path === path);
  return group ? group.top : null;
}

/** Drop measured heights whose rows are no longer in the layout (patches reloaded, rows folded). */
export function pruneMeasuredHeights(
  measured: Map<string, number>,
  entries: readonly DiffRowEntry[],
): void {
  const live = new Set(entries.map((entry) => entry.row.key));
  for (const key of [...measured.keys()]) {
    if (!live.has(key)) measured.delete(key);
  }
}
