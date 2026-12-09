import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { promptStartOf } from "./attachments";

/**
 * The skill a prompt opens with, marked as selected.
 *
 * The sent message carries the expanded skill body, but the box itself only
 * holds `/name` — so without a mark nothing tells the user a skill is
 * attached (ZCode answers this with a mention chip). The pill is a mark
 * decoration over the existing text, not a replaced token: `/name` stays in
 * the document, so vim motions, undo and `dd` behave as they do for every
 * other word (the image row's replace widgets are atomic precisely because a
 * single private-use character can be; a command name cannot).
 */

/** The `/name` token a prompt opens with, when `names` holds it. */
export interface SkillToken {
  name: string;
  /** Offsets inside the prompt string. */
  from: number;
  to: number;
}

/**
 * The leading `/name` of a prompt, when the name is one the user can pick.
 * Only the whole first word counts: `/name` must be followed by whitespace or
 * the end, so `/data/2026` and a half-typed `/struct` never look selected.
 */
export function skillToken(prompt: string, names: ReadonlySet<string>): SkillToken | null {
  const match = /^\/([A-Za-z0-9_-]+)(?=\s|$)/.exec(prompt);
  if (!match || !names.has(match[1])) return null;
  return { name: match[1], from: 0, to: match[0].length };
}

/**
 * The pill: a mark over the `/name` token at the start of the prompt. The
 * extension is rebuilt through a compartment when the mode's skills change.
 */
export function skillChipExtension(names: readonly string[]): Extension {
  const wanted = new Set(names);

  class SkillChips {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = build(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = build(update.view);
    }
  }

  function build(view: EditorView): DecorationSet {
    const start = promptStartOf(view.state.doc);
    const token = skillToken(view.state.doc.sliceString(start), wanted);
    if (!token) return Decoration.none;
    const builder = new RangeSetBuilder<Decoration>();
    // The leading slash is the command's syntax, not part of the name: so it is
    // collapsed to zero width while the document keeps `/name` for the send
    // path and the `/` popup.
    builder.add(start + token.from, start + token.from + 1, Decoration.replace({}));
    builder.add(
      start + token.from + 1,
      start + token.to,
      Decoration.mark({ class: "agent-skill-chip" }),
    );
    return builder.finish();
  }

  return ViewPlugin.fromClass(SkillChips, {
    decorations: (plugin: SkillChips) => plugin.decorations,
  });
}
