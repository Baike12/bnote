/**
 * The middle column owns the keyboard.
 *
 * Whenever a column claims the middle — a completed click in the layout or a
 * focus-region command — the caret must not stay in another column. The
 * reader is the reason this exists: a PDF never takes DOM focus, and a native
 * page leaves the main webview's activeElement untouched (see
 * `region.focus-notes`), so clicking the content used to leave the caret in
 * the notes editor: the layout said "the content is the column you work in"
 * while typing still landed in the notes. That is exactly the disagreement the
 * "the focused column is the middle one" contract forbids.
 *
 * `keepRegion` is the key region of the column that claimed the middle (the
 * reader is `reading`, the code column is `code`, the notes are `notes`). An
 * active element inside any other region is blurred; elements outside every
 * region (the body, an unbound toolbar button) are left alone.
 */
export function releaseColumnCaret(keepRegion: string): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return;
  const host = active.closest("[data-key-region]");
  if (!host || host.getAttribute("data-key-region") === keepRegion) return;
  active.blur();
}
