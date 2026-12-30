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
/** Uploaded documents by source: the native preview URL and the frame's message token. */
const documents = new Map<string, { url: string; token: string }>();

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

/**
 * The uploaded document of `code`, if this session already uploaded it.
 *
 * A remount (a conversation switch, a row scrolling back into the window)
 * otherwise re-uploads the wrapped document and mounts the iframe one IPC
 * round-trip later, painting the loading placeholder in between. Reading does
 * not reorder the map: entries expire in upload order exactly like the native
 * store's 64-entry FIFO, so a remembered URL cannot be evicted natively while
 * the frontend still hands it out (the frontend drops a source after 60 newer
 * uploads).
 */
export function knownPreviewDocument(code: string): { url: string; token: string } | null {
  return documents.get(code) ?? null;
}

export function rememberPreviewDocument(code: string, doc: { url: string; token: string }): void {
  documents.delete(code);
  documents.set(code, doc);
  while (documents.size > LIMIT) {
    const oldest = documents.keys().next().value;
    if (oldest === undefined) break;
    documents.delete(oldest);
  }
}

/** Test seam: the cache is a process-wide singleton. */
export function clearPreviewHeights(): void {
  heights.clear();
  documents.clear();
}
