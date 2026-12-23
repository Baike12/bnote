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
 * The open state once the work run is no longer the live tail.
 *
 * A run settles when the turn stops streaming or when a later row (assistant
 * text or the next work run) begins after it. The section collapses to its
 * statistics summary — the assistant's text rows are drawn outside it, and a
 * run with no text after it keeps its statistics on the summary, so the
 * process is one click away instead of filling the transcript. The user's
 * own toggle outranks the collapse; a turn that failed or that the user
 * stopped stays open, because its error or its stopped state is the thing to
 * read.
 */
export function openWhenSettled(
  section: WorkSection,
  turn: { error?: unknown; stopReason?: string | null },
): boolean {
  if (section.touched) return section.open;
  return Boolean(turn.error) || turn.stopReason === "aborted";
}
