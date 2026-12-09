/**
 * Preview heights survive unmounts.
 *
 * The transcript is virtualized: a unit that leaves the window unmounts and is
 * rebuilt when the reader scrolls back. The iframe's height arrives
 * asynchronously (upload → load → postMessage), so a remount would paint the
 * block at its short placeholder and grow it two frames later — measured in
 * the harness, the scroller's real height dipped 461px for ~40ms on every
 * remount. The virtualizer's spacers still hold the measured height, so the
 * range shrank under the reader, and a position at the end was clamped (the
 * view springs). A mounted unit must lay out at the height the geometry
 * assumes from its first frame; remembering the last measured height is what
 * makes that true.
 *
 * Keyed by the block's source: the same document reflows to its own height at
 * a given width, so a stale entry (the column resized since the last mount) is
 * one correction away — the frame reports its new height on mount.
 *
 * Bounded and least-recently-used, like the Mermaid markup cache.
 */
const LIMIT = 60;
const heights = new Map<string, number>();

/** The last measured height of `code`'s document, or null when it was never on screen. */
export function knownPreviewHeight(code: string): number | null {
  const height = heights.get(code);
  if (height === undefined) return null;
  heights.delete(code);
  heights.set(code, height);
  return height;
}

export function rememberPreviewHeight(code: string, height: number): void {
  heights.delete(code);
  heights.set(code, height);
  while (heights.size > LIMIT) {
    const oldest = heights.keys().next().value;
    if (oldest === undefined) break;
    heights.delete(oldest);
  }
}

/** Test seam: the cache is a process-wide singleton. */
export function clearPreviewHeights(): void {
  heights.clear();
}
