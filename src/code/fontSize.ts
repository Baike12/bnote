/**
 * The font size of the code pane.
 *
 * One value drives the code editor, the JSON editor (both the standalone pane
 * and the settings' code area), the integrated terminal, the file tree and the
 * project / session rail beside them. The note editor's own font size
 * (`settings.fontSize`) is independent: the two panes are read at different
 * viewing distances, so they own separate preferences.
 *
 * The value is stored in px and moves in half-pixel steps, which is fine
 * enough for a monospace grid and keeps the readout short.
 */

export const CODE_FONT_MIN = 10;
export const CODE_FONT_MAX = 20;
export const CODE_FONT_DEFAULT = 12.5;

/** Normalize a persisted size: bad data falls back to the default, and a value is clamped into range and snapped to a half pixel. */
export function normalizeCodeFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return CODE_FONT_DEFAULT;
  const clamped = Math.min(CODE_FONT_MAX, Math.max(CODE_FONT_MIN, value));
  return Math.round(clamped * 2) / 2;
}
