/**
 * Two completion triggers in the creative-mode input:
 * - `/skill-name`: pick a skill (only when / appears at the start of the text or after whitespace, so paths and code are not swallowed);
 * - `@path/to/file`: reference a vault file (triggers anywhere).
 *
 * A `/name` is expanded client-side into the skill body (CC's
 * `processPromptSlashCommand`): the box keeps the typed text, the model gets
 * the command metadata plus the body. `@path` is sent verbatim; the backend
 * attaches the file.
 */

export interface SuggestTrigger {
  kind: "skill" | "file";
  /** Index of the trigger start (including the / or @) in the text. */
  start: number;
  /** The query after / or @ (trigger start to caret, no whitespace). */
  query: string;
}

/** Nearest whitespace/word boundary before the caret. */
function lastWordStart(text: string, caret: number): number {
  let i = caret;
  while (i > 0) {
    const ch = text[i - 1];
    if (ch === " " || ch === "\n" || ch === "\t") break;
    i -= 1;
  }
  return i;
}

/**
 * Parse the completion trigger at the caret. null means no trigger.
 *
 * skill(`/`) fires only at the start of a line; file(`@`) fires anywhere,
 * because a file reference usually follows prose directly.
 */
export function parseSuggestTrigger(text: string, caret: number): SuggestTrigger | null {
  if (caret < 0 || caret > text.length) return null;
  const wordStart = lastWordStart(text, caret);
  const word = text.slice(wordStart, caret);
  if (word.startsWith("/")) {
    // Line-anchored: only the start of the text or a line break counts, so
    // `/data/2026` and a slash in a mid-line path never trigger it; @ has no such limit, a file reference usually follows prose.
    if (wordStart !== 0 && text[wordStart - 1] !== "\n") return null;
    return { kind: "skill", start: wordStart, query: word.slice(1) };
  }
  if (word.startsWith("@")) {
    return { kind: "file", start: wordStart, query: word.slice(1) };
  }
  return null;
}

/** Replace the trigger with the full reference; returns the new text and caret. */
export function applySuggestion(
  text: string,
  trigger: SuggestTrigger,
  replacement: string,
): { text: string; caret: number } {
  const insert = `${replacement} `;
  const next =
    text.slice(0, trigger.start) + insert + text.slice(trigger.start + 1 + trigger.query.length);
  const caret = trigger.start + insert.length;
  return { text: next, caret };
}

/**
 * Type the "/" that opens the command picker without typing it: the shortcut
 * lands exactly where a typed slash would, so the same rules apply.
 *
 * The slash only triggers at the start of a line (see parseSuggestTrigger),
 * so a caret in the middle of a paragraph gets its own line first — otherwise
 * the shortcut would insert a slash that opens nothing, which reads as "the
 * shortcut does not work". A selection is replaced, as typing over it would.
 */
export function insertSlashCommand(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): { text: string; caret: number } {
  const from = Math.max(0, Math.min(selectionStart, text.length));
  const to = Math.max(from, Math.min(selectionEnd, text.length));
  const before = text.slice(0, from);
  const separator = before === "" || before.endsWith("\n") ? "" : "\n";
  return { text: `${before}${separator}/${text.slice(to)}`, caret: from + separator.length + 1 };
}

/**
 * The message the model receives when the client has to deliver a skill body
 * itself — a mode without the Skill tool, or a `disable-model-invocation`
 * skill — CC's `getMessagesForPromptSlashCommand` flattened into one message:
 * command metadata first, then the body. The `$ARGUMENTS` substitution is the
 * backend's (`agent_read_skill` renders the body the same way the tool does),
 * so both delivery paths carry one implementation.
 */
export function buildSkillPrompt(body: string, name: string, args: string): string {
  const meta = `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`;
  return `${meta}${args ? `\n<command-args>${args}</command-args>` : ""}\n\n${body}`;
}

/**
 * The user-visible command an expanded skill prompt came from. A record written
 * before the banner fix still holds `<command-message>` metadata plus the full
 * skill body; the transcript must show the `/name args` the user typed.
 */
export function commandDisplay(text: string): string {
  const header =
    /^<command-message>[^\n]*<\/command-message>\n<command-name>(\/[^\n<]+)<\/command-name>(?:\n<command-args>([\s\S]*?)<\/command-args>)?(?:\n\n|$)/.exec(
      text,
    );
  if (!header) return text;
  const args = header[2]?.trim() ?? "";
  return args ? `${header[1]} ${args}` : header[1];
}
