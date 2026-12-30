/**
 * Rendered Mermaid SVGs survive unmounts.
 *
 * The transcript is virtualized: a unit that leaves the window unmounts and is
 * rebuilt when the reader scrolls back. Rendering one diagram costs about
 * 45 ms of main thread (measured: 34 diagrams, 1.6 s), so without a cache a
 * scroll through a session with diagrams re-runs mermaid for every remount —
 * measured 42 fps instead of 60 in WebKit. The key carries everything the
 * rendered markup depends on: source, theme and the conversation font size.
 *
 * The stored markup is a template with its render id replaced by a token, so
 * every mount gets its own id: two live copies of the same diagram must not
 * share a DOM id, and the `url(#…)` references inside the SVG resolve to the
 * copy that paints them.
 *
 * Bounded and least-recently-used: a long session may hold hundreds of
 * diagrams, and the cache must not keep every SVG alive.
 */
const LIMIT = 60;
const ID_TOKEN = "__bnote_mermaid_render_id__";
const cache = new Map<string, string>();

let idSeq = 0;

/** A DOM id no other mounted diagram shares. */
export function nextMermaidId(): string {
  idSeq += 1;
  return `bnote-mermaid-${idSeq}`;
}

export type MermaidTheme = "light" | "dark";

export function mermaidCacheKey(code: string, theme: MermaidTheme, fontSize: number): string {
  return `${theme}|${fontSize}|${code}`;
}

/**
 * Mermaid writes the diagram's accessibility title (frontmatter `accTitle` /
 * `accTitle:` line) as a <title> child of the root <svg>, and browsers show any
 * <title> as a native hover tooltip over the diagram. The name still belongs
 * on the svg, so move it into aria-label and drop the element.
 */
export function hoistSvgTitle(svg: string): string {
  const match = /<title id="chart-title-[^"]*">([\s\S]*?)<\/title>/.exec(svg);
  if (match === null) return svg;
  const label = match[1].replace(/"/g, "&quot;");
  return svg
    .replace(match[0], "")
    .replace(/aria-labelledby="chart-title-[^"]*"/, () => `aria-label="${label}"`);
}

export function readMermaidSvg(key: string, id: string): string | null {
  const template = cache.get(key);
  if (template === undefined) return null;
  // Refresh its position: the first entry is the least recently used.
  cache.delete(key);
  cache.set(key, template);
  return template.split(ID_TOKEN).join(id);
}

export function storeMermaidSvg(key: string, svg: string, id: string): void {
  cache.delete(key);
  cache.set(key, svg.split(id).join(ID_TOKEN));
  while (cache.size > LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test seam: the cache is a process-wide singleton. */
export function clearMermaidCache(): void {
  cache.clear();
}
