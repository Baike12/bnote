import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { Text } from "@codemirror/state";
import { insideFencedCode } from "./context";
import { useAppStore } from "@/state/appStore";
import { DONE_STAMP_RE, todayStamp } from "@/lib/todoStamp";
import { parseDailyDoc } from "@/daily/model";
import { BULLET_ITEM_RE, ORDERED_ITEM_RE, TODO_PREFIX } from "./ops";

/**
 * Cycles each cursor line: plain → `- [ ]` → `- [x] ✅ date` → plain.
 * Completing stamps today's date; the last step strips marker and stamp so
 * the line returns to exactly its pre-todo text.
 *
 * Cursor model (same as toggleList): a collapsed cursor inside the line's
 * prefix zone — line start through the end of the (old or new) marker — lands
 * right behind the new `- [ ] ` so typing continues at the item text (an empty
 * line toggled to a todo puts the caret after the checkbox, not before the
 * hidden marker). Cursors deeper in the text keep their anchored text via
 * change mapping. `delta` carries earlier lines' net length change so later
 * selections land correctly in multi-cursor dispatches.
 */
export function toggleTodo(view: EditorView) {
  const state = view.state;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const sels: { anchor: number; head: number }[] = [];
  const seenLines = new Set<number>();
  let delta = 0;

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.head);
    if (seenLines.has(line.number)) continue;
    seenLines.add(line.number);

    const task = /^(\s*)((?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\](.*)$/.exec(line.text);
    if (task) {
      const markFrom = line.from + task[1].length + task[2].length;
      const tail = task[4];
      const stamp = DONE_STAMP_RE.exec(tail);
      const textEnd = markFrom + 3 + (stamp ? stamp.index : tail.length);
      if (task[3] === " ") {
        // Todo → done: flip the box, (re)stamp today's date at line end.
        changes.push({ from: markFrom + 1, to: markFrom + 2, insert: "x" });
        changes.push({ from: textEnd, to: line.to, insert: ` ✅ ${todayStamp()}` });
        delta += ` ✅ ${todayStamp()}`.length - (line.to - textEnd);
      } else {
        // Done → plain: strip marker + checkbox and the stamp entirely.
        const lead = tail.startsWith(" ") || tail.startsWith("\t") ? 1 : 0;
        const textStart = Math.min(markFrom + 3 + lead, textEnd);
        changes.push({ from: line.from + task[1].length, to: textStart, insert: "" });
        if (stamp) changes.push({ from: textEnd, to: line.to, insert: "" });
        delta -= textStart - (line.from + task[1].length) + (line.to - textEnd);
      }
      continue;
    }

    // Bullet / ordered item without a checkbox: swap the marker for the task.
    const list = /^(\s*)(?:[-*+]|\d+[.)])(\s+)/.exec(line.text);
    if (list) {
      const markerLen = list[0].length - list[1].length;
      const indentLen = list[1].length;
      changes.push({
        from: line.from + indentLen,
        to: line.from + list[0].length,
        insert: "- [ ] ",
      });
      if (range.empty && range.head - line.from <= indentLen + markerLen) {
        const target = line.from + delta + indentLen + TODO_PREFIX.length;
        sels.push({ anchor: target, head: target });
      }
      delta += TODO_PREFIX.length - markerLen;
      continue;
    }

    const indent = line.text.match(/^\s*/)?.[0] ?? "";
    changes.push({ from: line.from + indent.length, insert: "- [ ] " });
    if (range.empty && range.head - line.from <= indent.length) {
      const target = line.from + delta + indent.length + TODO_PREFIX.length;
      sels.push({ anchor: target, head: target });
    }
    delta += TODO_PREFIX.length;
  }
  if (changes.length === 0) return;

  view.dispatch({
    changes,
    selection: sels.length
      ? EditorSelection.create(sels.map((s) => EditorSelection.range(s.anchor, s.head)))
      : undefined,
    userEvent: "input.bnote-todo",
  });
}

export type ListKind = "bullet" | "numbered";

/**
 * Per-line list toggle behind the Cmd+; (bullet) / Cmd+Shift+; (numbered)
 * commands. Converting a line to the target kind replaces a foreign marker
 * (an ordered item keeps its checkbox when demoted to a bullet and vice
 * versa); a line that already is the target kind drops back to plain text,
 * stripping marker and checkbox together. Lines inside fenced code are left
 * alone — their markup is literal text. The selection spans every covered
 * line; a cursor sitting on the affected prefix moves behind the new marker
 * so typing continues at the line content.
 */
export function toggleList(view: EditorView, kind: ListKind) {
  const state = view.state;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const sels: { anchor: number; head: number }[] = [];
  const seenLines = new Set<number>();
  const doc = state.doc;
  let delta = 0;
  // Marker head (bullet/ordered sign + gap) and optional task checkbox.
  const headLen = (m: RegExpExecArray) => m[2].length + m[3].length;
  const boxLen = (m: RegExpExecArray) => m[4]?.length ?? 0;

  for (const range of state.selection.ranges) {
    // range.to may sit on the first column of an untouched line.
    const firstLine = doc.lineAt(range.from).number;
    const lastLine = doc.lineAt(Math.max(range.from, range.to - 1)).number;
    for (let n = firstLine; n <= lastLine; n++) {
      if (seenLines.has(n)) continue;
      seenLines.add(n);
      const line = doc.line(n);

      // With the tree covering that line the tree query is used (it
      // recognizes deeply indented fences); the empty tree of a freshly
      // loaded file does not find them. Fence lines do not take part in the
      // list/heading conversion: the tree query handles the tree-ready case
      // and the line scan is the fallback when the tree has not caught up —
      // otherwise converting right after a file switch would also rewrite the
      // markers inside the fence.
      const probePos = Math.min(line.from + 1, doc.length);
      if (insideFencedCode(state, probePos)) continue;

      const bullet = BULLET_ITEM_RE.exec(line.text);
      const ordered = ORDERED_ITEM_RE.exec(line.text);
      const indent =
        (bullet ? bullet[1] : ordered ? ordered[1] : /^\s*/.exec(line.text)?.[0])?.length ?? 0;
      const indentEnd = line.from + indent;
      let remLen = 0;
      let insLen = 0;

      if (kind === "bullet") {
        if (bullet) {
          // Already a bullet: cancel the list, checkbox included.
          remLen = headLen(bullet) + boxLen(bullet);
          changes.push({ from: indentEnd, to: indentEnd + remLen, insert: "" });
        } else if (ordered) {
          remLen = headLen(ordered);
          insLen = "- ".length;
          changes.push({ from: indentEnd, to: indentEnd + remLen, insert: "- " });
        } else {
          insLen = "- ".length;
          changes.push({ from: indentEnd, insert: "- " });
        }
      } else if (ordered) {
        // Already numbered: cancel the list, checkbox included.
        remLen = headLen(ordered) + boxLen(ordered);
        changes.push({ from: indentEnd, to: indentEnd + remLen, insert: "" });
      } else if (bullet) {
        remLen = headLen(bullet);
        insLen = "1. ".length;
        changes.push({ from: indentEnd, to: indentEnd + remLen, insert: "1. " });
      } else {
        insLen = "1. ".length;
        changes.push({ from: indentEnd, insert: "1. " });
      }

      if (range.empty && range.head >= line.from && range.head - line.from <= indent + remLen) {
        const target = line.from + delta + indent + insLen;
        sels.push({ anchor: target, head: target });
      }
      delta += insLen - remLen;
    }
  }
  if (changes.length === 0) return;

  view.dispatch({
    changes,
    selection: sels.length
      ? EditorSelection.create(sels.map((s) => EditorSelection.range(s.anchor, s.head)))
      : undefined,
    userEvent: "input.bnote-list",
  });
}

/**
 * The round trip: body -> the end of the last todo item of the document
 * header -> back to the position before the jump. The header todo block =
 * the run of todo lines (`- [ ]` / `- [x]` / ordered todos, blank lines
 * allowed in between) starting at the "start line"; the first non-empty,
 * non-todo line ends the block.
 *
 * The start line depends on the shape of the file: for a daily note
 * (Daily/YYYY-MM-DD.md) the todo area is 重要紧急 of its fixed template (see
 * planDailyTodoJump); for other notes the header todo area is the very top of
 * the file (from line 1)
 * — in a note todos are habitually written on the first line (writing them to
 * the top of the note is the same position for the cross-file sync), and
 * that is true even when the first line is an H1 heading: a new todo is
 * inserted before the title. When the header has no todo block yet, an empty
 * todo is created (under the 重要紧急 heading for a daily note, at the top of
 * the document for a plain note, with the caret after the todo marker so you
 * can type right away); pressing it again returns to the previous position. When the
 * caret is already at the header position but a return memory exists, it
 * jumps back.
 */
const HEADER_TODO_RE = /^(\s*)(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\]/;
const BLANK_LINE_RE = /^\s*$/;
/** The daily note test: a date file name under the Daily directory (same shape as dailyPathFor). */
export const DAILY_FILE_RE = /(^|\/)Daily\/\d{4}-\d{2}-\d{2}\.md$/;

/** The decision of one ⌘T (a pure function, the contract lives in ops.test.ts):
 *  jump = jump to anchor; back = go back to the return memory; stay = silently
 *  do nothing; create = insert `insert` at `at` and put the caret at `cursor`
 *  (after the todo marker). */
export type HeaderTodoPlan =
  | { action: "jump"; anchor: number }
  | { action: "back" }
  | { action: "stay" }
  | { action: "create"; at: number; insert: string; cursor: number };

export function planHeaderTodoJump(
  doc: Text,
  headLine: number,
  hasReturn: boolean,
  isDaily: boolean,
): HeaderTodoPlan {
  // A daily note has a fixed structure: its "header todos" are 重要紧急 (the
  // other two lists have their own writers - quick capture and rollover).
  if (isDaily) return planDailyTodoJump(doc, headLine, hasReturn);
  const start = 1;
  let first: number | null = null;
  let last: number | null = null;
  // Scan only up to the first non-empty non-todo line: the header block is
  // usually a few lines, so the cost does not depend on the document length.
  for (let n = start; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    if (HEADER_TODO_RE.test(text)) {
      if (first === null) first = n;
      last = n;
      continue;
    }
    if (BLANK_LINE_RE.test(text)) continue;
    break; // the first non-empty non-todo line ends the header todo block
  }
  if (first !== null && last !== null) {
    if (headLine >= first && headLine <= last) {
      return hasReturn ? { action: "back" } : { action: "stay" };
    }
    return { action: "jump", anchor: doc.line(last).to };
  }
  // The header has no todo block yet. The caret already sits at "where the
  // block will grow" (the start line or the heading before it): with a return
  // memory it jumps back (the round trip comes first), otherwise it creates
  // the block in place; a caret after the start line remembers where it came
  // from and creates the block.
  if (headLine <= start && hasReturn) return { action: "back" };
  // Plain note: the empty todo becomes the first line of the file (an H1
  // heading is pushed to the second line as well — the header todo area of a
  // note is the very top of the file). An empty document gets no trailing
  // newline; a non-empty document has its original first line pushed down.
  // The caret always lands at the end of the `- [ ] ` line (after the todo
  // marker), regardless of whether the inserted string carries a trailing
  // newline.
  const insert = doc.lines === 1 && doc.line(1).text === "" ? "- [ ] " : "- [ ] \n";
  return { action: "create", at: 0, insert, cursor: "- [ ] ".length };
}

/**
 * ⌘T inside a daily note: the target is 重要紧急 - jump to the end of its last
 * entry, or create an empty todo under its heading when the list is empty. A
 * legacy note (written before the fixed template) addresses the list under the
 * title, which is what its first section means; the first engine write upgrades
 * the file and keeps that list as 重要紧急.
 */
function planDailyTodoJump(doc: Text, headLine: number, hasReturn: boolean): HeaderTodoPlan {
  const section = parseDailyDoc(doc).sections["important-urgent"];
  const first = section.entries[0]?.start ?? null;
  const last = section.entries.length > 0 ? section.lastListLine : null;
  if (first !== null && last !== null) {
    if (headLine >= first && headLine <= last) {
      return hasReturn ? { action: "back" } : { action: "stay" };
    }
    return { action: "jump", anchor: doc.line(last).to };
  }
  if (headLine <= section.anchor && hasReturn) return { action: "back" };
  const at = doc.line(section.anchor).to;
  const insert = "\n- [ ] ";
  return { action: "create", at, insert, cursor: at + insert.length };
}

/**
 * The "where I came from" memory of the round trip: file path -> the caret
 * (line number + column) and scroll position before the jump. Evicted in
 * access order with a cap of 64 entries (enough for any realistic multi-file
 * round-trip workflow), so the memory usage stays bounded. It is read and
 * written only when the shortcut is pressed, never hooked into any editing
 * cycle. It stores line and column rather than an absolute pos: after the
 * jump the user types at the target and the content of the origin line is
 * unaffected, so the return is exact. ⌘T (the header todo) and ⌘⇧B (the
 * callout anchor) each keep their own copy, and the two round-trip memories
 * never overwrite each other.
 */
interface ReturnSpot {
  line: number;
  col: number;
  scroll: number;
}

const RETURN_MAX = 64;

function makeReturnMemory() {
  const map = new Map<string, ReturnSpot>();
  return {
    has: (path: string) => map.has(path),
    get: (path: string) => map.get(path),
    /** Writes the spot and refreshes the eviction order. */
    set(path: string, spot: ReturnSpot) {
      map.delete(path);
      map.set(path, spot);
      if (map.size > RETURN_MAX) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    },
    /** Only refreshes the eviction order (the memory survives the jump back, so the round trip can be taken repeatedly). */
    touch(path: string) {
      const spot = map.get(path);
      if (spot === undefined) return;
      map.delete(path);
      map.set(path, spot);
    },
    clear: () => map.clear(),
  };
}

const headerTodoReturn = makeReturnMemory();
export const calloutReturn = makeReturnMemory();

/** Test hook: clears the round-trip memory (the module-level Map would leak across test cases). */
export function resetHeaderTodoReturnForTest(): void {
  headerTodoReturn.clear();
}

/** Test hook: clears the ⌘⇧B round-trip memory. */
export function resetCalloutReturnForTest(): void {
  calloutReturn.clear();
}

export function jumpHeaderTodos(view: EditorView): void {
  const state = view.state;
  const doc = state.doc;
  const path = useAppStore.getState().currentFile ?? "";
  const head = state.selection.main.head;
  const headLine = doc.lineAt(head).number;
  const headCol = head - doc.lineAt(head).from;
  const plan = planHeaderTodoJump(
    state.doc,
    headLine,
    headerTodoReturn.has(path),
    DAILY_FILE_RE.test(path),
  );
  if (plan.action === "stay") return;
  if (plan.action === "back") {
    // Already at the target: go back to where the note was written (a
    // line/column anchor, clamped to the line end when the line got shorter).
    const saved = headerTodoReturn.get(path)!;
    headerTodoReturn.touch(path); // refresh the eviction order, the round trip can be taken repeatedly
    const line = doc.line(Math.min(saved.line, doc.lines));
    view.dispatch({
      selection: { anchor: Math.min(line.from + saved.col, line.to) },
      scrollIntoView: true,
    });
    view.scrollDOM.scrollTop = Math.max(0, Math.min(saved.scroll, view.scrollDOM.scrollHeight));
    return;
  }
  // In the body: remember the current position, then jump to the target or
  // create an empty todo. When the created whole line is inserted before the
  // origin, the origin's line number shifts with the insertion (the column
  // within the line stays the same).
  let line = headLine;
  if (plan.action === "create" && plan.at <= doc.line(headLine).from) {
    line = headLine + (plan.insert.split("\n").length - 1);
  }
  headerTodoReturn.set(path, {
    line,
    col: headCol,
    scroll: Math.round(view.scrollDOM.scrollTop),
  });
  if (plan.action === "create") {
    // The empty todo grows at the start of the header and the caret lands at
    // the end of the `- [ ] ` line, ready to type.
    view.dispatch({
      changes: [{ from: plan.at, insert: plan.insert }],
      selection: { anchor: plan.cursor },
      scrollIntoView: true,
      userEvent: "input.bnote-header-todo",
    });
    return;
  }
  view.dispatch({
    selection: { anchor: plan.anchor },
    scrollIntoView: true,
  });
}

export function toggleWrap(view: EditorView, marker: string) {
  const state = view.state;
  const changes: { from: number; to?: number; insert: string }[] = [];
  const sels: { anchor: number; head: number }[] = [];
  let delta = 0;

  for (const range of state.selection.ranges) {
    const { from, to } = range;
    const text = state.sliceDoc(from, to);

    // Unwrap when the markers sit right outside the selection.
    const before = state.sliceDoc(Math.max(0, from - marker.length), from);
    const after = state.sliceDoc(to, Math.min(state.doc.length, to + marker.length));
    if (before === marker && after === marker) {
      changes.push({ from: from - marker.length, to: from, insert: "" });
      changes.push({ from: to, to: to + marker.length, insert: "" });
      sels.push({ anchor: from - marker.length + delta, head: to - marker.length + delta });
      delta -= marker.length * 2;
      continue;
    }

    // Unwrap when the selection itself is wrapped.
    if (text.startsWith(marker) && text.endsWith(marker) && text.length >= marker.length * 2) {
      const inner = text.slice(marker.length, text.length - marker.length);
      changes.push({ from, to, insert: inner });
      sels.push({ anchor: from + delta, head: from + inner.length + delta });
      delta += inner.length - text.length;
      continue;
    }

    // Wrap (or place empty markers with the cursor inside).
    changes.push({ from, to, insert: marker + text + marker });
    sels.push({
      anchor: from + delta + marker.length,
      head: to + delta + marker.length,
    });
    delta += marker.length * 2;
  }

  view.dispatch({
    changes,
    selection: EditorSelection.create(sels.map((s) => EditorSelection.range(s.anchor, s.head))),
    userEvent: "input.bnote-wrap",
  });
}
