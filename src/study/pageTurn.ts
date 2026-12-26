/**
 * Where the page-turn command lands: the column that sits in the middle of a
 * three-column layout.
 *
 * The middle column is the current mode's slot in the appStore's
 * `mainColumns` — the pane the user works in takes it (a click inside a
 * column, the assistant's focusin, or a focus region command), and it is
 * sticky within that mode. The same state decides the layout's geometry and
 * the key target, which is why they cannot disagree.
 *
 * Each pane registers its own handler slot here and withdraws it on unmount;
 * the command layer only asks "can it turn" and "turn it", never which reader
 * is mounted. The content column of study mode (PDF / web page) and the
 * assistant conversation are targets. The code and invest content columns are
 * not: the code editor owns PageUp/PageDown natively, and the market chart has
 * its own keys — a page-turn there would steal them.
 */
import { hasThreeColumnLayout, selectMainColumn, useAppStore } from "@/state/appStore";

export interface PageTurnHandlers {
  /** Whether the context allows turning the page (not while a selection is
   *  being made or a dialog is open). */
  canFlip: () => boolean;
  prev: () => void;
  next: () => void;
}

/**
 * The column in the middle right now. Null when the middle column is not a
 * page-turn target: no three-column layout is on screen, the notes editor
 * holds it (CodeMirror pages itself, so the key must pass through), or the
 * code editor (which pages itself) / the invest chart holds it.
 */
export function pageTurnTarget(): "agent" | "content" | null {
  const state = useAppStore.getState();
  if (!hasThreeColumnLayout(state.mode)) return null;
  const mainColumn = selectMainColumn(state);
  if (mainColumn === "agent") return "agent";
  if (mainColumn === "notes") return null;
  return state.mode === "study" ? "content" : null;
}

// One slot per reader. The PDF and the web page coexist briefly while the
// content switches, so each cleanup only clears its own slot and never
// overwrites what the other just registered.
let pdfHandlers: PageTurnHandlers | null = null;
let webHandlers: PageTurnHandlers | null = null;
// Each assistant surface registers its own slot: the main panel stays mounted
// behind the side-question popup, and only one of them may own the key. The
// popup wins while it is open; its cleanup never clears the main slot. The
// "is it the middle column" question stays the resolver's.
let agentHandlers: PageTurnHandlers | null = null;
let agentPopupHandlers: PageTurnHandlers | null = null;

export type AgentPageTurnSlot = "main" | "popup";

export function setPdfPageTurn(handlers: PageTurnHandlers | null): void {
  pdfHandlers = handlers;
}

export function setWebPageTurn(handlers: PageTurnHandlers | null): void {
  webHandlers = handlers;
}

export function setAgentPageTurn(
  handlers: PageTurnHandlers | null,
  slot: AgentPageTurnSlot = "main",
): void {
  if (slot === "popup") agentPopupHandlers = handlers;
  else agentHandlers = handlers;
}

function activeHandlers(): PageTurnHandlers | null {
  // While an overlay (settings, command palette, quick switcher) is open the
  // columns are behind it: the global binding must not scroll them.
  if (useAppStore.getState().modal !== null) return null;
  switch (pageTurnTarget()) {
    case "agent":
      // The popup floats above the panel: while it is open, it is the
      // assistant surface the reader sees and pages.
      return agentPopupHandlers ?? agentHandlers;
    case "content":
      // Only one kind of study content is active at a time; preferring the PDF
      // only defends against the two slots briefly coexisting.
      return pdfHandlers ?? webHandlers;
    default:
      return null;
  }
}

/** The command's `when`: with no target, the key passes through unchanged. */
export function canTurnPage(): boolean {
  const handlers = activeHandlers();
  return handlers !== null && handlers.canFlip();
}

export function turnPage(delta: 1 | -1): boolean {
  const handlers = activeHandlers();
  if (!handlers || !handlers.canFlip()) return false;
  if (delta > 0) handlers.next();
  else handlers.prev();
  return true;
}
