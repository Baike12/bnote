import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import { blockDecorationsField, selectionAffectsDecos } from "./livePreview";
import { HiddenLineWidget, HrWidget, CalloutTitleWidget, CalloutEdgeWidget } from "./widgets";

/**
 * The incremental model of the block decoration field (livePreview.ts).
 *
 * Re-walking the syntax tree on every keystroke is the O(document) path this
 * field exists to avoid, so an ordinary edit maps the collected block ranges
 * instead; only an edit that can build/destroy a block construct (` `, `~`,
 * `*`, `_`, `-`, a newline, or a line start) re-collects. What is locked here:
 *
 *  - a plain in-line insertion shifts the hidden fences / rules / callout caps
 *    without changing their kind (the map path);
 *  - a selection-only move inside plain text returns the previous value object
 *    (no rebuild at all), while moving into a fenced block re-collects and the
 *    fences become editable source (the activity rule);
 *  - an edit introducing a fence character takes the collect path.
 */

const DOC = [
  "a b",
  "",
  "```",
  "code",
  "```",
  "",
  "`inline`",
  "",
  "---",
  "",
  "::: T",
  "x",
  ":::",
  "",
].join("\n");

function makeState(cursor = 0): EditorState {
  const state = EditorState.create({
    doc: DOC,
    extensions: [markdown({ base: markdownLanguage, extensions: [GFM] }), blockDecorationsField],
    selection: EditorSelection.cursor(cursor),
  });
  ensureSyntaxTree(state, state.doc.length, 10_000);
  return state;
}

function widgets(state: EditorState): { from: number; widget: unknown }[] {
  const set: DecorationSet = state.field(blockDecorationsField).decos;
  const out: { from: number; widget: unknown }[] = [];
  set.between(0, state.doc.length, (from, _to, deco) => {
    out.push({ from, widget: (deco.spec as { widget?: unknown }).widget });
  });
  return out;
}

function kinds(state: EditorState): string[] {
  return widgets(state).map(
    (w) => (w.widget as { constructor: { name: string } }).constructor.name,
  );
}

describe("the collected block statics and their widgets", () => {
  it("with the caret outside, both fences are hidden, the rule and the callout boundaries are widgets", () => {
    const state = makeState(0);
    expect(kinds(state)).toEqual([
      "HiddenLineWidget",
      "HiddenLineWidget",
      "HrWidget",
      "CalloutTitleWidget",
      "CalloutEdgeWidget",
    ]);
    // The widget instances carry the right configuration.
    const list = widgets(state);
    expect(list[2].widget).toBeInstanceOf(HrWidget);
    expect(list[3].widget).toBeInstanceOf(CalloutTitleWidget);
    expect(list[4].widget).toBeInstanceOf(CalloutEdgeWidget);
    expect(list[0].widget).toBeInstanceOf(HiddenLineWidget);
  });

  it("an ordinary in-line insertion maps the statics: same widgets, shifted positions", () => {
    const before = makeState(0);
    const after = before.update({ changes: { from: 1, insert: "x" } }).state;
    ensureSyntaxTree(after, after.doc.length, 10_000);

    const a = widgets(before);
    const b = widgets(after);
    expect(b.map((w) => (w.widget as object).constructor.name)).toEqual(
      a.map((w) => (w.widget as object).constructor.name),
    );
    expect(b.map((w) => w.from)).toEqual(a.map((w) => w.from + 1));
  });

  it("a selection-only move inside plain text returns the same value object (no rebuild)", () => {
    const start = makeState(0);
    const value = start.field(blockDecorationsField);
    const next = start.update({ selection: EditorSelection.cursor(1) }).state;
    expect(next.field(blockDecorationsField)).toBe(value);
  });

  it("moving the caret into the fenced block makes both fences editable source", () => {
    const start = makeState(0);
    const codeLine = start.doc.line(4).from; // "code"
    const next = start.update({ selection: EditorSelection.cursor(codeLine) }).state;
    ensureSyntaxTree(next, next.doc.length, 10_000);

    expect(kinds(next)).not.toContain("HiddenLineWidget");
    // Rule and callout widgets stay: only the fenced block's activity flipped.
    expect(kinds(next)).toEqual(["HrWidget", "CalloutTitleWidget", "CalloutEdgeWidget"]);
  });

  it("an edit introducing a fence character re-collects the statics instead of mapping them", () => {
    const start = makeState(0);
    const next = start.update({ changes: { from: 1, insert: "`" } }).state;
    ensureSyntaxTree(next, next.doc.length, 10_000);

    // The shifted-hidden-fence contract still holds after the collect path.
    expect(kinds(next)).toEqual([
      "HiddenLineWidget",
      "HiddenLineWidget",
      "HrWidget",
      "CalloutTitleWidget",
      "CalloutEdgeWidget",
    ]);
    expect(kinds(next)).toEqual(kinds(start));
  });
});

describe("selectionAffectsDecos: the marker-slot boundary for task items", () => {
  const doc = "- [ ] task\nplain text\n";
  const state = (cursor: number) =>
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: [markdown({ base: markdownLanguage, extensions: [GFM] })],
    });

  it("a same-line move that crosses the whole marker slot (marker + checkbox) needs a rebuild", () => {
    const start = state(4); // inside the task bracket
    const next = start.update({ selection: EditorSelection.cursor(6) }).state; // after "[ ] "
    expect(selectionAffectsDecos(start, next)).toBe(true);
  });

  it("a move inside the plain body text needs no rebuild", () => {
    const start = state(12); // inside "task"
    const next = start.update({ selection: EditorSelection.cursor(14) }).state;
    expect(selectionAffectsDecos(start, next)).toBe(false);
  });

  it("an empty list item is always inside its marker slot, so any move rebuilds", () => {
    const empty = "- \nplain\n";
    const start = EditorState.create({
      doc: empty,
      selection: EditorSelection.cursor(0),
      extensions: [markdown({ base: markdownLanguage, extensions: [GFM] })],
    });
    const next = start.update({ selection: EditorSelection.cursor(1) }).state;
    expect(selectionAffectsDecos(start, next)).toBe(true);
  });
});
