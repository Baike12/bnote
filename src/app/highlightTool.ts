/**
 * The global highlight-tool switch behind `view.toggle-highlight` (⌘Esc).
 *
 * Each highlightable surface owns its own tool state — the Agent panel
 * (markdown prose and HTML previews), the PDF reader and the study web page —
 * because their tool models differ (a boolean, the highlight alone, the web
 * highlight/note pair). That owner stays the single writer; this module only
 * routes the shortcut of the focused region to the mounted surface, mirroring
 * study/pageTurn.ts so the command layer never asks which reader is mounted.
 */
import { useAppStore } from "@/state/appStore";
import type { KeyRegion } from "@/commands/keys";

/** The surfaces that can carry the highlight tool. */
export type HighlightSurface = "agent" | "pdf" | "web";

/** One surface's tool switch. */
export interface HighlightSurfaceSlot {
  /** Whether the surface is ready to take the switch (a PDF still reading its annotations is not). */
  enabled: () => boolean;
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

/**
 * Which surface the shortcut targets in a key region: the Agent panel in the
 * Agent region, the open study content in the reading region. Null everywhere
 * else, so the key passes through untouched there.
 */
export function highlightSurfaceFor(
  region: KeyRegion,
  contentKind: "pdf" | "url" | null,
): HighlightSurface | null {
  if (region === "agent") return "agent";
  if (region !== "reading") return null;
  if (contentKind === "pdf") return "pdf";
  if (contentKind === "url") return "web";
  return null;
}

function slotFor(region: KeyRegion): HighlightSurfaceSlot | null {
  const state = useAppStore.getState();
  if (state.modal !== null) return null;
  const surface = highlightSurfaceFor(region, state.studyContent?.kind ?? null);
  return surface === null ? null : slots[surface];
}

/** The command's `when`: a surface of the region is mounted and ready for the switch. */
export function canToggleHighlight(region: KeyRegion): boolean {
  const slot = slotFor(region);
  return slot !== null && slot.enabled();
}

/** Runs the focused surface's switch; false when nothing could take it. */
export function toggleHighlight(region: KeyRegion): boolean {
  const slot = slotFor(region);
  if (slot === null || !slot.enabled()) return false;
  slot.toggle();
  return true;
}
