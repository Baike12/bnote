import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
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

/** What the composer needs from a skill: its name pill and its argument hints. */
export interface SkillHint {
  name: string;
  /** Frontmatter `argument-hint`: the static hint shown after `/name `. */
  argumentHint?: string;
  /** Frontmatter `arguments`: progressive `[name]` placeholders. */
  argumentNames?: readonly string[];
}

/**
 * The positional arguments of a skill invocation, parsed the way CC's
 * `parseArguments` (shell-quote) does: quoted runs stay one argument, a
 * backslash escapes the next character, unquoted shell operators separate
 * arguments, and an unbalanced quote falls back to the whitespace split.
 */
export function parseSkillArguments(args: string): string[] {
  if (!args.trim()) return [];
  const fallback = () => args.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < args.length && '$`"\\\n'.includes(args[i + 1])) {
        current += args[++i];
        started = true;
      } else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= args.length) return fallback();
      current += args[++i];
      started = true;
      continue;
    }
    if (/\s/.test(ch) || "|&;<>".includes(ch)) {
      if (started) {
        out.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) return fallback();
  if (started) out.push(current);
  return out;
}

/**
 * The dim argument hint CC draws after a complete `/name ` command:
 * - `/name ` (one trailing space): the static `argument-hint`, else the
 *   progressive `[argName]` placeholders;
 * - `/name a b ` (arguments plus a trailing space): the remaining `[argName]`
 *   placeholders, based on the already typed argument count.
 * Anything without the trailing space shows nothing, as in CC.
 */
export function skillArgumentHint(prompt: string, skill: SkillHint): string | null {
  if (!prompt.startsWith("/")) return null;
  const space = prompt.indexOf(" ");
  if (space === -1 || prompt.slice(1, space) !== skill.name) return null;
  const argsText = prompt.slice(space + 1);
  const exactlyOneTrailingSpace = prompt.length === space + 1;
  if (exactlyOneTrailingSpace && skill.argumentHint) return skill.argumentHint;
  if (!prompt.endsWith(" ") || !skill.argumentNames?.length) return null;
  const typed = parseSkillArguments(argsText).length;
  const remaining = skill.argumentNames.slice(typed);
  return remaining.length > 0 ? remaining.map((name) => `[${name}]`).join(" ") : null;
}

class SkillHintWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  eq(other: SkillHintWidget) {
    return other.text === this.text;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "agent-skill-hint";
    span.setAttribute("aria-hidden", "true");
    span.textContent = this.text;
    return span;
  }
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
 * The pill: a mark over the `/name` token at the start of the prompt, plus the
 * dim argument hint after the trailing space. The extension is rebuilt through
 * a compartment when the mode's skills change.
 */
export function skillChipExtension(skills: readonly SkillHint[]): Extension {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const wanted = new Set(byName.keys());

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
    const prompt = view.state.doc.sliceString(start);
    const token = skillToken(prompt, wanted);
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
    const skill = byName.get(token.name);
    const hint = skill ? skillArgumentHint(prompt, skill) : null;
    if (hint) {
      const end = start + prompt.length;
      builder.add(end, end, Decoration.widget({ widget: new SkillHintWidget(hint), side: 1 }));
    }
    return builder.finish();
  }

  return ViewPlugin.fromClass(SkillChips, {
    decorations: (plugin: SkillChips) => plugin.decorations,
  });
}
