/**
 * Three-way merge of one day document (base / local / remote), entry-level.
 *
 * The document is the fixed daily template (see daily/model): `# title`, then
 * `# 待办` with the `## 重要紧急` / `## 紧急不重要` / `## 重要不紧急` lists, then
 * `# 足迹`. Each list is merged on its own - an entry never crosses a section,
 * so a phone completing a todo in 重要紧急 and a desktop capturing one into
 * 紧急不重要 both land. The previous template's titles (今日待办 / 临时待办 /
 * 历史待办) are read as aliases of the same three sections, so an old note merges
 * into the current template instead of losing its entries.
 *
 * The identity of a top-level entry is its todo text (checkbox and done stamp
 * stripped), the same rule the cross-file link engine uses. Per entry: a side
 * that differs from base wins over an unmodified other side; both modified →
 * local wins (the user is looking at that screen). Deletion loses against a
 * remote modification, so a phone edit is never erased by a desktop delete.
 * Reorders follow the local sequence when local actually reordered, otherwise
 * the remote one.
 *
 * The title and the tail (everything that is not a template heading or a list
 * entry - prose written under 足迹, a line typed between two lists) merge as one
 * block: the side that changed keeps its version, and the tail is re-emitted
 * after `# 足迹`, so no user text is dropped.
 *
 * Pure string arithmetic - no editor, no IO - so sync.ts can run it against
 * editor documents and disk files alike, and the whole rule set is locked
 * down in merge.test.ts.
 */

import { DAILY_SHELL, matchShellHeading, SECTION_KEYS, type DailySection } from "@/daily/model";

const LIST_LINE_RE = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(.*)$/;
const BOX_RE = /^\[([ xX])\][ \t]?/;
const BLANK_RE = /^\s*$/;
const HEADER_RE = /^#\s/;
const HEADING_RE = /^(#{1,6})[ \t]+(.*)$/;
/** A heading numbering prefix (`1.1 `), stripped so the lookup survives auto-numbering. */
const NUMBER_RE = /^\d+(\.\d+)*[ \t]+/;
/** Trailing " ✅ YYYY-MM-DD" completion stamp, with surrounding whitespace. */
const DONE_STAMP_RE = /(\s*✅\s*\d{4}-\d{2}-\d{2})\s*$/;

interface Block {
  identity: string;
  /** The whole entry (root + deeper list lines), verbatim. */
  lines: string[];
}

interface ParsedDoc {
  /** The `# …` line, or null. */
  header: string | null;
  /** Whether every heading of the fixed template is present: a note created before it carries no opinion about the other two sections. */
  shell: boolean;
  /** The three todo lists of the template (a legacy note: its head list is the first section). */
  sections: Record<DailySection, Block[]>;
  /** Every line outside the template's headings and entry lists, in document order. */
  rest: string;
}

function isSectionKey(key: string): key is DailySection {
  return (SECTION_KEYS as readonly string[]).includes(key);
}

function headingOf(line: string): { level: number; title: string } | null {
  const m = HEADING_RE.exec(line);
  if (!m) return null;
  return { level: m[1].length, title: m[2].replace(NUMBER_RE, "").trim() };
}

function identityOf(rootText: string): string {
  return rootText.replace(DONE_STAMP_RE, "").trim();
}

/** Top-level entries of the list starting at `from` (0-based): a blank line continues only when a list line follows it. */
function listBlocks(lines: string[], from: number): { blocks: Block[]; end: number } {
  let i = from;
  while (i < lines.length && BLANK_RE.test(lines[i])) i++;
  const blocks: Block[] = [];
  let cur: Block | null = null;
  let end = from;
  for (; i < lines.length; i++) {
    const text = lines[i];
    if (BLANK_RE.test(text)) {
      if (i + 1 < lines.length && LIST_LINE_RE.test(lines[i + 1])) continue;
      break;
    }
    const p = LIST_LINE_RE.exec(text);
    if (!p) break;
    if (p[1].length === 0) {
      const box = BOX_RE.exec(p[4]);
      const content = box ? p[4].slice(box[0].length) : p[4];
      cur = { identity: identityOf(content), lines: [text] };
      blocks.push(cur);
    } else if (cur) {
      cur.lines.push(text);
    } else {
      break; // a deeper line before any top-level entry is not part of the list
    }
    end = i + 1;
  }
  return { blocks, end };
}

/** Heading line indices of every template part present; a current title wins over a previous-template alias. */
function locateParts(lines: string[]): Map<string, number> {
  const found = new Map<string, number>();
  const visit = (legacy: boolean) => {
    for (let i = 0; i < lines.length; i++) {
      const h = headingOf(lines[i]);
      if (!h) continue;
      const hit = matchShellHeading(h.level, h.title);
      if (!hit || hit.legacyTitle !== legacy || found.has(hit.key)) continue;
      found.set(hit.key, i);
    }
  };
  visit(false);
  visit(true);
  return found;
}

/** Parses a document into the fixed template's pieces; a note created before the template (title + one list) parses with its head list as the first section. */
function parseDoc(doc: string): ParsedDoc {
  const lines = doc.split("\n");
  const header = lines.length >= 1 && HEADER_RE.test(lines[0]) ? lines[0] : null;
  const found = locateParts(lines);
  const shell = DAILY_SHELL.every((p) => found.has(p.key));
  const sections = {} as Record<DailySection, Block[]>;
  for (const key of SECTION_KEYS) sections[key] = [];
  /** Line indices consumed by the template (headings and entry lists). */
  const consumed = new Set<number>();
  if (header !== null) consumed.add(0);
  if (shell) {
    for (const part of DAILY_SHELL) {
      const at = found.get(part.key) ?? 0;
      consumed.add(at);
      if (!isSectionKey(part.key)) continue;
      const { blocks, end } = listBlocks(lines, at + 1);
      sections[part.key] = blocks;
      for (let i = at + 1; i < end; i++) consumed.add(i);
    }
  } else {
    const { blocks, end } = listBlocks(lines, header !== null ? 1 : 0);
    sections[SECTION_KEYS[0]] = blocks;
    for (let i = header !== null ? 1 : 0; i < end; i++) consumed.add(i);
  }
  const rest = lines
    .filter((_, i) => !consumed.has(i))
    .join("\n")
    .trim();
  return { header, shell, sections, rest };
}

function blocksByIdentity(blocks: Block[]): Map<string, Block> {
  const map = new Map<string, Block>();
  for (const b of blocks) {
    if (!map.has(b.identity)) map.set(b.identity, b);
  }
  return map;
}

function orderOf(blocks: Block[]): Map<string, number> {
  const order = new Map<string, number>();
  blocks.forEach((b, i) => {
    if (!order.has(b.identity)) order.set(b.identity, i);
  });
  return order;
}

function sameLines(a: string[] | undefined, b: string[]): boolean {
  if (a === undefined || a.length !== b.length) return false;
  return a.every((l, i) => l === b[i]);
}

/** Three-way merge of one section's entries; the winning sequence plus the additions. */
function mergeBlocks(base: Block[], local: Block[], remote: Block[]): string[][] {
  const baseMap = blocksByIdentity(base);
  const localMap = blocksByIdentity(local);
  const remoteMap = blocksByIdentity(remote);

  // The identities base knew about that both sides still hold: whichever
  // side actually reordered against base decides the sequence.
  const commonInBase = base
    .filter((x) => localMap.has(x.identity) && remoteMap.has(x.identity))
    .map((x) => x.identity);
  const commonInLocal = local.filter((x) => remoteMap.has(x.identity)).map((x) => x.identity);
  const localReordered = commonInLocal.join("\n") !== commonInBase.join("\n");
  const remoteOrder = orderOf(remote);

  const merged = new Map<string, string[]>();
  const addedOrder: string[] = [];
  const keep = (identity: string, lines: string[] | null) => {
    if (lines === null) return; // deleted on the winning side
    if (!merged.has(identity)) addedOrder.push(identity);
    merged.set(identity, lines);
  };

  // 1. Every identity base knew about: three-way per entry.
  for (const block of base) {
    const id = block.identity;
    const inLocal = localMap.get(id);
    const inRemote = remoteMap.get(id);
    const localChanged = inLocal !== undefined && !sameLines(inLocal.lines, block.lines);
    const remoteChanged = inRemote !== undefined && !sameLines(inRemote.lines, block.lines);
    if (inLocal === undefined && inRemote === undefined) continue; // deleted on both sides
    if (inRemote === undefined) {
      // Deleted remotely: keep it only when local modified the content.
      keep(id, localChanged ? inLocal!.lines : null);
      continue;
    }
    if (inLocal === undefined) {
      // Deleted locally: a remote modification restores it.
      keep(id, remoteChanged ? inRemote.lines : null);
      continue;
    }
    keep(
      id,
      localChanged || !sameLines(inLocal.lines, block.lines) ? inLocal.lines : inRemote.lines,
    );
  }

  // 2. Local additions, in local order.
  for (const block of local) {
    if (baseMap.has(block.identity) || merged.has(block.identity)) continue;
    keep(block.identity, block.lines);
  }

  // 3. Remote additions, in remote order (identical text added on both sides
  //    collapses into one entry via the merged check above).
  for (const block of remote) {
    if (baseMap.has(block.identity) || merged.has(block.identity)) continue;
    keep(block.identity, block.lines);
  }

  const orderedCommon = localReordered
    ? commonInLocal
    : [...commonInBase].sort((a, z) => (remoteOrder.get(a) ?? 0) - (remoteOrder.get(z) ?? 0));
  const body: string[][] = [];
  for (const id of orderedCommon) {
    const lines = merged.get(id);
    if (lines) body.push(lines);
  }
  for (const id of addedOrder) {
    if (orderedCommon.includes(id)) continue;
    const lines = merged.get(id);
    if (lines) body.push(lines);
  }
  return body;
}

/** Merge the three documents into the fixed template shape. */
export function mergeDocs(base: string, local: string, remote: string): string {
  const b = parseDoc(base);
  const l = parseDoc(local);
  const r = parseDoc(remote);

  const header = l.header !== b.header ? l.header : r.header;
  const rest = l.rest !== b.rest ? l.rest : r.rest;
  // A side without the fixed template has no opinion about the other two lists
  // (it cannot even show them): its own copy counts as "unchanged from base"
  // instead of "everything deleted".
  const side = (doc: ParsedDoc, key: DailySection) =>
    doc.shell ? doc.sections[key] : b.sections[key];
  const sections = {} as Record<DailySection, string[][]>;
  for (const key of SECTION_KEYS) {
    const first = key === SECTION_KEYS[0];
    sections[key] = mergeBlocks(
      b.sections[key],
      first ? l.sections[key] : side(l, key),
      first ? r.sections[key] : side(r, key),
    );
  }

  const out: string[] = [];
  if (header !== null) out.push(header);
  for (const part of DAILY_SHELL) {
    if (out.length > 0) out.push("");
    out.push("#".repeat(part.level) + " " + part.title);
    if (!isSectionKey(part.key)) continue;
    const entries = sections[part.key];
    if (entries.length === 0) continue;
    out.push("");
    out.push(...entries.flat());
  }
  if (rest !== "") {
    if (out.length > 0) out.push("");
    out.push(...rest.split("\n"));
  }
  return out.join("\n").replace(/\s+$/, "") + "\n";
}
