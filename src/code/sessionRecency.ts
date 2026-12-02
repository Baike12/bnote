/**
 * The agent panel's session MRU: when each coding session was last shown.
 *
 * The session switcher orders by it. It lives in localStorage rather than in
 * the transcript record: "opened" is a fact about this window's use, not about
 * the conversation, and rewriting a record just to bump a row would also move
 * its `updatedAt` (the backend summarizes that as the record's time).
 *
 * Losing the map is harmless: the switcher falls back to each record's own
 * update time, so only the order of sessions this app has not shown changes.
 */

export const SESSION_RECENCY_KEY = "bnote-agentSessionRecency";
/** How many sessions the map keeps. */
export const SESSION_RECENCY_LIMIT = 300;

/** The identity of a session row: the same id may exist under two checkouts. */
export function sessionRecencyKey(workdir: string, id: string): string {
  return `${workdir}\u0000${id}`;
}

/** The parts of Web Storage this module writes. */
export type RecencyStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): RecencyStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // Storage access can throw when the browser blocks it for the origin.
    return null;
  }
}

/** Parse the stored map, dropping anything that is not a positive timestamp. */
export function parseSessionRecency(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, number> = {};
    for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
      if (typeof at === "number" && Number.isFinite(at) && at > 0) out[key] = at;
    }
    return out;
  } catch {
    return {};
  }
}

export function loadSessionRecency(
  storage: RecencyStorage | null = defaultStorage(),
): Record<string, number> {
  if (!storage) return {};
  try {
    return parseSessionRecency(storage.getItem(SESSION_RECENCY_KEY));
  } catch {
    return {};
  }
}

/**
 * Mark a session as shown now. The oldest entries are pruned so a long-lived
 * window cannot grow the value without bound.
 */
export function rememberSessionOpened(
  workdir: string,
  id: string,
  now = Date.now(),
  storage: RecencyStorage | null = defaultStorage(),
): void {
  if (!workdir || !id || !storage) return;
  const map = loadSessionRecency(storage);
  map[sessionRecencyKey(workdir, id)] = now;
  const kept = Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SESSION_RECENCY_LIMIT);
  try {
    storage.setItem(SESSION_RECENCY_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Private mode / quota: the switcher still works, ordering falls back to
    // the records' own times.
  }
}
