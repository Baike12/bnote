/**
 * The open-state rules of a turn's collapsible work section (ZCode's
 * ConversationWorkSegmentFlow), kept out of the component so the rules — not
 * only the markup — are testable.
 *
 * The section's open state has one writer. A card inside the section is a
 * disclosure of its own with its own writer; whether it is open says nothing
 * about the section.
 */

/** What the section shows and what the user has done with it. */
export interface WorkSection {
  /** Whether the section is expanded. */
  open: boolean;
  /** The user toggled the section's own summary; that choice outranks the auto rules. */
  touched: boolean;
}

/** One `toggle` event of a `<details>`, reduced to what the rules need. */
export interface SectionToggle {
  /** The event came from the section's own `<details>`, not from a card inside it. */
  own: boolean;
  /** The state the DOM holds after the toggle. */
  next: boolean;
  /** The state this component last rendered. */
  rendered: boolean;
}

/**
 * Apply one `toggle` event to the section.
 *
 * A card inside the section has its own open state and its own writer. React
 * routes the child's toggle to this handler (toggle events bubble, and
 * descendant `<details>` share the ancestor's `onToggle`), but the section
 * must not follow it: counting a card's open as the user's choice pinned the
 * section open for good, so a turn in which the reader had inspected one tool
 * never collapsed when it completed.
 *
 * A `<details>` reports every write of its `open` property back as a `toggle`
 * event — the HTML spec queues one whenever the attribute changes — and React
 * writes it both on mount and on every state change. That echo is not a click:
 * counting it marked every streamed turn "opened by hand", so the section
 * never collapsed when its turn ended (observed in the browser: the mount echo
 * of `open={streaming}` arrived as a single `toggle next=true` event, and the
 * done edge left the section open). A toggle that reproduces the rendered
 * state is therefore ignored.
 *
 * Both directions of a real toggle are the user's choice. Recording only the
 * opens let the next automatic rule reopen a section the user had just
 * collapsed.
 */
export function applySectionToggle(section: WorkSection, toggle: SectionToggle): WorkSection {
  if (!toggle.own) return section;
  if (toggle.next === toggle.rendered) return section;
  return { open: toggle.next, touched: true };
}

/**
 * The open state while the turn still streams.
 *
 * The answer row is drawn outside the section, so the moment its text starts
 * the section has nothing the reader is waiting for any more: it collapses
 * then, not at the turn's end. Collapsing only after the answer had streamed
 * moved the text being read up by the section's height (observed as a jump).
 * A tool call after that text turns it into narration again (the row moves
 * back inside the section) and the section opens with it — both sides follow
 * the same trailing-text row that decides what is drawn outside. The user's
 * own choice outranks both, the same rule as `openWhenSettled`.
 */
export function openWhileStreaming(section: WorkSection, hasAnswer: boolean): boolean {
  if (section.touched) return section.open;
  return !hasAnswer;
}

/**
 * The open state once the turn stops streaming.
 *
 * The section collapses to "已工作 N 秒" whatever the turn ended on — an
 * answer is drawn outside it, and a turn that ends on work keeps its statistics
 * on the summary, so the process is one click away instead of filling the
 * transcript. The user's own toggle outranks the collapse; a turn that failed
 * or that the user stopped stays open, because its error or its stopped state
 * is the thing to read.
 */
export function openWhenSettled(
  section: WorkSection,
  turn: { error?: unknown; stopReason?: string | null },
): boolean {
  if (section.touched) return section.open;
  return Boolean(turn.error) || turn.stopReason === "aborted";
}
