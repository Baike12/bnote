/**
 * How many file tabs a project keeps open.
 *
 * The tab strip is the place the reader returns to, not a log of everything
 * ever opened: past a handful of tabs it stops being scannable and pushes the
 * toolbar around. The limit is a setting (default 5); the eviction rule is
 * pure so the store only has to close what this returns.
 */

/** A corrupted value must never close the tab being opened. */
export const MIN_TAB_LIMIT = 1;
/** Beyond a strip this long the budget is the window, not the setting. */
export const MAX_TAB_LIMIT = 30;
export const DEFAULT_TAB_LIMIT = 5;

export function tabLimitOf(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TAB_LIMIT;
  return Math.min(MAX_TAB_LIMIT, Math.max(MIN_TAB_LIMIT, Math.round(value)));
}

/**
 * The tabs to close before `incoming` opens, oldest first.
 *
 * A path that is already open adds no tab, so it evicts nothing (switching
 * between open files must not close one of them). Otherwise the front of the
 * list leaves until `incoming` fits — lowering the limit and then opening one
 * file trims the strip back to it.
 */
export function tabsToEvict(tabs: readonly string[], incoming: string, limit: number): string[] {
  if (tabs.includes(incoming)) return [];
  const cap = tabLimitOf(limit);
  const overflow = tabs.length - cap + 1;
  return overflow > 0 ? tabs.slice(0, overflow) : [];
}
