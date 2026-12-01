export interface TreeRow {
  relPath: string | null;
  name: string | null;
  renaming: boolean;
  value: string | null;
  selection: [number | null, number | null] | null;
  focused: boolean;
  kbdCursor: boolean;
}

export interface LinkPanelState {
  /** The viewport coordinates of the panel's outer box (to assert it sticks to the caret line / flips above / is clamped into the viewport). */
  rect: { left: number; top: number; right: number; bottom: number };
  query: string | null;
  rows: { name: string; path: string; active: boolean }[];
  /** The caret line (viewport coordinates) -- used to compare against the panel position. */
  caretRect: { left: number; top: number; bottom: number } | null;
}
