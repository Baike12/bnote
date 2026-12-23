/**
 * Citations in an invest answer: the backend records every research tool
 * result as evidence under an id (`e1`, `e2`, ...) and prints its header on
 * the result's first line; the model writes those ids in brackets after a
 * claim (`[e7]`, or `[e7, e12]` for several). People read them numbered
 * `[1]`, `[2]`, ... by first appearance, with a list of sources — the same
 * rule as TradingAgents' citation contract.
 *
 * Pure string functions: the transcript computes a turn's numbering once and
 * hands it to every text row, so a streaming answer and its settled form carry
 * the same numbers.
 */

/** One cited source: its number in the turn and the evidence header it stands for. */
export interface CitationSource {
  /** Evidence id the model cited, for example "e3". */
  id: string;
  /** 1-based number the reader sees, assigned by first appearance. */
  n: number;
  /** The evidence header without its id. */
  descriptor: string;
}

/** `[e3] invest_quote · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22` */
const HEADER = /^\[(e[1-9]\d*)\] (.+)$/;

/** One cited id, or a range of them (`e3-e6`, hyphen or dash). */
const ID = String.raw`e[1-9]\d*`;
const ITEM = String.raw`${ID}(?:\s*[-\u2013\u2014]\s*${ID})?`;
/** Commas and semicolons separate items; full-width punctuation is accepted too. */
const GROUP_BODY = String.raw`(${ITEM}(?:\s*[,;，；]\s*${ITEM})*)`;
const GROUP = new RegExp(String.raw`\[\s*${GROUP_BODY}\s*\]`, "g");

/**
 * The evidence headers a turn's tool results carry, keyed by id. The header
 * is always the first line (`with_header` in the Rust evidence module, and the
 * subagent report decorator); a body line that happens to start the same way
 * is data, not evidence.
 */
export function evidenceRecords(outputs: Iterable<string | undefined>): Map<string, string> {
  const records = new Map<string, string>();
  for (const output of outputs) {
    if (!output) continue;
    const newline = output.indexOf("\n");
    const first = (newline < 0 ? output : output.slice(0, newline)).trimEnd();
    const match = HEADER.exec(first);
    if (match && !records.has(match[1])) records.set(match[1], match[2].trim());
  }
  return records;
}

/**
 * A bracket's ids in the order written: each id as given, and a range's ids
 * from one end to the other — the ends as given and those between only where
 * `exists` says there is such a result.
 */
function idsOf(group: string, exists: (id: string) => boolean): string[] {
  return group.split(/[,;，；]/).flatMap((item) => {
    const ends = item.split(/[-\u2013\u2014]/).map((end) => end.trim());
    const from = ends[0];
    const to = ends[1];
    if (!from) return [];
    if (!to) return [from];
    const a = Number(from.slice(1));
    const b = Number(to.slice(1));
    const step = a <= b ? 1 : -1;
    const ids = [from];
    for (let n = a + step; n !== b; n += step) {
      const id = `e${n}`;
      if (exists(id)) ids.push(id);
    }
    if (b !== a) ids.push(to);
    return ids;
  });
}

/**
 * The ids a text cites, each once, in the order they first appear; `exists`
 * decides which ids inside a range exist. Unknown single ids pass through;
 * the caller that resolves them drops them.
 */
export function citedIds(text: string, exists: (id: string) => boolean): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(GROUP)) {
    for (const id of idsOf(match[1], exists)) ids.add(id);
  }
  return [...ids];
}

/** The records a text cites, numbered by first appearance; unknown ids are left out. */
export function citeSources(text: string, records: ReadonlyMap<string, string>): CitationSource[] {
  const sources: CitationSource[] = [];
  for (const id of citedIds(text, (id) => records.has(id))) {
    const descriptor = records.get(id);
    if (descriptor === undefined) continue;
    sources.push({ id, n: sources.length + 1, descriptor });
  }
  return sources;
}

/**
 * The turn's citation list: ids cited anywhere in its text, numbered by first
 * appearance, resolved against the evidence headers of its tool outputs.
 */
/** Shared empty answer: callers memo on this prop, so a fresh `[]` per delta
 *  would break every completed text row's memo. */
const NO_CITATIONS: CitationSource[] = [];

export function turnCitations(
  turnText: string,
  outputs: Iterable<string | undefined>,
): CitationSource[] {
  const records = evidenceRecords(outputs);
  return records.size === 0 ? NO_CITATIONS : citeSources(turnText, records);
}

/**
 * The text with each cited id written as its source's number (`[e7, e12]` as
 * `[1, 2]`, a range by each of its sources); an id with no source is left
 * out, and a bracket left empty goes with the space before it.
 */
export function numberCitations(
  text: string,
  sources: readonly Pick<CitationSource, "id" | "n">[],
): string {
  const numbers = new Map(sources.map((source) => [source.id, source.n]));
  return text.replace(
    new RegExp(String.raw`\s?${GROUP.source}`, "g"),
    (whole: string, group: string) => {
      const known = [
        ...new Set(
          idsOf(group, (id) => numbers.has(id))
            .map((id) => numbers.get(id))
            .filter((n): n is number => n !== undefined),
        ),
      ];
      const space = whole.startsWith("[") ? "" : whole[0];
      return known.length ? `${space}[${known.join(", ")}]` : "";
    },
  );
}

/** The turn's sources that a piece of text cites (for the answer's source list). */
export function citedIn(text: string, sources: readonly CitationSource[]): CitationSource[] {
  const known = new Set(sources.map((source) => source.id));
  const cited = new Set(citedIds(text, (id) => known.has(id)));
  return sources.filter((source) => cited.has(source.id));
}
