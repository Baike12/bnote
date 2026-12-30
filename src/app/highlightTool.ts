/**
 * The global highlight-tool switch behind `view.toggle-highlight` (⌘Esc).
 *
 * Each highlightable surface owns its own tool state — the Agent panel
 * (markdown prose and HTML previews), the PDF reader and the study web page —
 * because their tool models differ (a boolean, the highlight alone, the web
 * highlight/note pair). That owner stays the single writer; this module only
 * routes the shortcut to the mounted surface, mirroring study/pageTurn.ts so
 * the command layer never asks which reader is mounted.
 *
 * In study mode the target is the middle column (`mainColumn`), not the
 * keyboard region: the content reader and the Agent panel can both carry a
 * highlight tool, clicking either one puts it in the middle, and the column
 * the user is working in is the one the shortcut must act on. When the middle
 * is the notes column or holds a material with no tool, an active highlight
 * still exits. Outside study mode only the Agent panel has a tool, so it takes
 * the key whenever it is on screen.
 */
import { selectMainColumn, useAppStore, type AppMode } from "@/state/appStore";

/** The surfaces that can carry the highlight tool. */
export type HighlightSurface = "agent" | "pdf" | "web";

/** One surface's tool switch. */
export interface HighlightSurfaceSlot {
  /** Whether the surface is ready to take the switch (a PDF still reading its annotations is not). */
  enabled: () => boolean;
  /** Whether the tool is currently on (an active tool exits before another is entered). */
  active: () => boolean;
  /** Flips the highlight tool on or off. */
  toggle: () => void;
}

const slots: Record<HighlightSurface, HighlightSurfaceSlot | null> = {
  agent: null,
  pdf: null,
  web: null,
};

/** Registers a surface's tool switch; the cleanup only clears its own slot. */
export function registerHighlightSurface(
  surface: HighlightSurface,
  slot: HighlightSurfaceSlot,
): () => void {
  slots[surface] = slot;
  return () => {
    if (slots[surface] === slot) slots[surface] = null;
  };
}

/** The content column's highlight surface for an open study material. */
function contentSurface(kind: "pdf" | "url" | null): HighlightSurface | null {
  if (kind === "pdf") return "pdf";
  if (kind === "url") return "web";
  return null;
}

/**
 * The slot of a surface, or null while it is not on screen / not ready. The
 * reading surfaces belong to the study layout: its parked shape keeps them
 * mounted (the page stays alive), so the mode decides whether they may take
 * the key, not the mount.
 */
function usableSlot(surface: HighlightSurface, mode: AppMode): HighlightSurfaceSlot | null {
  if ((surface === "pdf" || surface === "web") && mode !== "study") return null;
  const slot = slots[surface];
  if (!slot || !slot.enabled()) return null;
  return slot;
}

/** The surface whose tool is currently on, if any (so ⌘Esc can always exit it). */
function activeSlot(mode: AppMode, kind: "pdf" | "url" | null): HighlightSurfaceSlot | null {
  const content = contentSurface(kind);
  const order: HighlightSurface[] = content ? [content, "agent"] : ["agent"];
  for (const surface of order) {
    const slot = usableSlot(surface, mode);
    if (slot?.active()) return slot;
  }
  return null;
}

function slotFor(): HighlightSurfaceSlot | null {
  const state = useAppStore.getState();
  if (state.modal !== null) return null;
  const kind = state.studyContent?.kind ?? null;
  if (state.mode !== "study") return usableSlot("agent", state.mode);
  const middle = selectMainColumn(state);
  if (middle === "agent") return usableSlot("agent", "study");
  if (middle === "content") {
    const surface = contentSurface(kind);
    const slot = surface ? usableSlot(surface, "study") : null;
    if (slot) return slot;
  }
  // Notes in the middle (or content without a highlightable material): no
  // surface sits in the middle, but an active highlight still exits here.
  return activeSlot("study", kind);
}

/** The command's `when`: the target surface is mounted and ready. */
export function canToggleHighlight(): boolean {
  return slotFor() !== null;
}

/** Runs the switch on the resolved surface; false when nothing could take it. */
export function toggleHighlight(): boolean {
  const slot = slotFor();
  if (slot === null) return false;
  slot.toggle();
  return true;
}
