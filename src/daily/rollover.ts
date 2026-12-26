import { EditorState, type Text } from "@codemirror/state";
import { fenceStateScan } from "@/editor/context";
import {
  addEntryToSection,
  blockEnd,
  dailyScaffold,
  parseDailyDoc,
  parseListLine,
  SECTION_KEYS,
  textAfterChanges,
  type DailySection,
} from "./model";

/**
 * Todo rollover: what a newly created daily note inherits from the previous one.
 * Each section carries its own unfinished blocks into the same section of the
 * new note - an item never changes section by rolling over. Pure text model
 * beside model.ts; engine.dailyScaffoldWithRollover wires it to the disk.
 */

/** Unfinished blocks per section of the previous note (a section without entries may be omitted). */
export type RolloverBlocks = Partial<Record<DailySection, string[][]>>;

const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;

/** Lines kept from a block: the unfinished lines plus the ancestor chain of every unfinished descendant; null when nothing is unfinished. */
function carriedLines(doc: Text, rootNo: number, endNo: number): string[] | null {
  const indent: number[] = [];
  const kept: boolean[] = [];
  for (let n = rootNo; n <= endNo; n++) {
    const p = parseListLine(doc.line(n).text);
    if (!p) break; // blockEnd guarantees every line up to endNo is a list line
    indent.push(p.indent.length);
    kept.push(p.box === " ");
  }
  // Add anchors bottom-up: when the window of deeper consecutive lines holds a
  // kept descendant, this line has to stay too, otherwise the hierarchy breaks.
  // The window closes at the first line with indent <= this line's, so it never
  // reaches into a sibling subtree.
  for (let i = kept.length - 2; i >= 0; i--) {
    if (kept[i]) continue;
    for (let j = i + 1; j < kept.length && indent[j] > indent[i]; j++) {
      if (kept[j]) {
        kept[i] = true;
        break;
      }
    }
  }
  if (!kept.some(Boolean)) return null;
  const lines: string[] = [];
  for (let i = 0; i < kept.length; i++) if (kept[i]) lines.push(doc.line(rootNo + i).text);
  return lines;
}

/** Top-level list blocks (lines inside fenced code do not count): root line
 *  number and block end line. The root is a list line with indent 0 (todo or plain
 *  bullet - filtering is left to the caller, which knows the semantics). */
function topBlocks(doc: Text, fenced: boolean[]): { rootNo: number; endNo: number }[] {
  const out: { rootNo: number; endNo: number }[] = [];
  let n = 1;
  while (n <= doc.lines) {
    if (fenced[n - 1]) {
      n++;
      continue;
    }
    const p = parseListLine(doc.line(n).text);
    if (!p || p.indent.length > 0) {
      n++;
      continue;
    }
    const end = blockEnd(doc, n);
    out.push({ rootNo: n, endNo: end });
    n = end + 1;
  }
  return out;
}

/**
 * Block extraction for todo rollover: every block inside the three todo sections
 * of the previous note that contains an unfinished item (including blocks rooted
 * at a plain bullet and todos with empty text - handwritten shapes in the daily
 * note get no special casing), bucketed by the section it lives in. A note
 * without the fixed template falls back to the whole document, all of it in the
 * first section - which is what it was before the template existed. The
 * footprint section is deliberately left out: a bullet written there is prose,
 * not a todo. The rollover rule lives in carriedLines.
 */
export function rolloverBlocks(prevText: string): RolloverBlocks {
  const doc = EditorState.create({ doc: prevText }).doc;
  const fenced = fenceStateScan(doc);
  const daily = parseDailyDoc(doc);
  const out: RolloverBlocks = {};
  for (const key of SECTION_KEYS) out[key] = [];
  const blocks = topBlocks(doc, fenced);
  if (!daily.shell) {
    const first = SECTION_KEYS[0];
    for (const b of blocks) {
      const carried = carriedLines(doc, b.rootNo, b.endNo);
      if (carried) out[first]?.push(carried);
    }
    return out;
  }
  for (const key of SECTION_KEYS) {
    const region = daily.sections[key];
    if (region.entries.length === 0) continue;
    const from = region.entries[0].start;
    const to = region.lastListLine;
    for (const b of blocks) {
      if (b.rootNo < from || b.rootNo > to) continue;
      const carried = carriedLines(doc, b.rootNo, b.endNo);
      if (carried) out[key]?.push(carried);
    }
  }
  return out;
}

/** The most recent daily note date earlier than `today` among the file names in
 *  Daily/; null when there is none. After a few days without writing we roll over
 *  from the most recent note, not strictly from "yesterday". */
export function previousDailyFile(names: string[], today: string): string | null {
  let best: string | null = null;
  for (const name of names) {
    const m = DATE_FILE_RE.exec(name);
    if (!m || m[1] >= today) continue;
    if (best === null || m[1] > best) best = m[1];
  }
  return best;
}

/** Initial content of a new daily note: the fixed template (the caller may pass
 *  another base text) plus the rolled-over blocks, each in the same section it
 *  lived in on the previous note. */
export function composeDailyScaffold(
  day: string,
  blocks: RolloverBlocks,
  base: string = dailyScaffold(day),
): string {
  let text = base;
  for (const key of SECTION_KEYS) {
    for (const block of blocks[key] ?? []) {
      const doc = EditorState.create({ doc: text }).doc;
      for (const step of addEntryToSection(doc, key, block, "end", day).steps) {
        text = textAfterChanges(text, step);
      }
    }
  }
  return text;
}
