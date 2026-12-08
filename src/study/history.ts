/**
 * Study-mode content history: PDFs and web pages are kept in two separate
 * lists. They are different kinds of material (one lives in the vault, one is
 * a URL that can go stale) and the middle-column menu shows them under
 * separate buttons — interleaving them in one list would make neither easy to
 * find.
 *
 * Entries are newest-first, deduplicated by identity (absolute PDF path /
 * URL), and capped so a long-lived config does not grow without bound.
 */

export interface StudyPdfEntry {
  /** Absolute path inside the vault. */
  path: string;
  /** Vault-relative path (display + portability when the vault moves). */
  relPath: string;
  title: string;
  /** Unix ms of the last open. */
  at: number;
}

export interface StudyUrlEntry {
  url: string;
  /** The title derived when the page was opened (the domain for a plain web page). */
  title: string;
  /**
   * The name the user gave the page; it wins over `title` wherever the entry is
   * shown. A field of its own on purpose: opening the page again derives the
   * title once more, and that automatic write must never erase a manual name.
   * Absent means "no name yet".
   */
  name?: string;
  at: number;
}

/** The title to show for a web page: the user's name when there is one. */
export function urlTitle(entry: StudyUrlEntry): string {
  return entry.name || entry.title;
}

/**
 * A book opened in WeRead. The url is the reader route (origin + pathname,
 * no query); the reading progress lives in the WeRead account, so this only
 * records "where it was opened".
 */
export interface WereadBookEntry {
  url: string;
  title: string;
  at: number;
}

export interface StudyHistory {
  pdfs: StudyPdfEntry[];
  urls: StudyUrlEntry[];
  weread: WereadBookEntry[];
}

export const STUDY_HISTORY_LIMIT = 30;

export function emptyStudyHistory(): StudyHistory {
  return { pdfs: [], urls: [], weread: [] };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Tolerates a hand-edited or older config.json: whatever does not validate is
 * dropped, never allowed to crash the app at startup.
 */
export function normalizeStudyHistory(raw: unknown): StudyHistory {
  if (!isRecord(raw)) return emptyStudyHistory();
  const pdfs: StudyPdfEntry[] = [];
  const urls: StudyUrlEntry[] = [];
  if (Array.isArray(raw.pdfs)) {
    for (const item of raw.pdfs) {
      if (!isRecord(item)) continue;
      const path = str(item.path);
      const title = str(item.title);
      if (!path || !title) continue;
      pdfs.push({
        path,
        relPath: str(item.relPath) ?? title,
        title,
        at: num(item.at),
      });
    }
  }
  if (Array.isArray(raw.urls)) {
    for (const item of raw.urls) {
      if (!isRecord(item)) continue;
      const url = str(item.url);
      const title = str(item.title);
      if (!url || !title) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      urls.push({ url, title, at: num(item.at), ...(name ? { name } : {}) });
    }
  }
  const weread: WereadBookEntry[] = [];
  if (Array.isArray(raw.weread)) {
    for (const item of raw.weread) {
      if (!isRecord(item)) continue;
      const url = str(item.url);
      const title = str(item.title);
      if (!url || !title) continue;
      weread.push({ url, title, at: num(item.at) });
    }
  }
  // Older configs also carried `codes` (code projects were a study material);
  // code projects are their own mode now, so the list is simply dropped here.
  return {
    pdfs: pdfs.slice(0, STUDY_HISTORY_LIMIT),
    urls: urls.slice(0, STUDY_HISTORY_LIMIT),
    weread: weread.slice(0, STUDY_HISTORY_LIMIT),
  };
}

function cap<T>(list: T[]): T[] {
  return list.length > STUDY_HISTORY_LIMIT ? list.slice(0, STUDY_HISTORY_LIMIT) : list;
}

/** Moves/reinserts the opened PDF at the head of the list. */
export function pushPdfEntry(
  history: StudyHistory,
  entry: Omit<StudyPdfEntry, "at"> & { at?: number },
): StudyHistory {
  const at = entry.at ?? Date.now();
  const next: StudyPdfEntry = {
    path: entry.path,
    relPath: entry.relPath,
    title: entry.title,
    at,
  };
  return {
    ...history,
    pdfs: cap([next, ...history.pdfs.filter((e) => e.path !== next.path)]),
  };
}

/** Moves/reinserts the opened web page at the head of the list. */
export function pushUrlEntry(
  history: StudyHistory,
  entry: Omit<StudyUrlEntry, "at"> & { at?: number },
): StudyHistory {
  const at = entry.at ?? Date.now();
  // The name survives a reopen: it is the user's, not the page's, and the
  // derived title recorded here would otherwise overwrite it every time.
  const name = entry.name ?? history.urls.find((e) => e.url === entry.url)?.name;
  const next: StudyUrlEntry = {
    url: entry.url,
    title: entry.title,
    at,
    ...(name ? { name } : {}),
  };
  return {
    ...history,
    urls: cap([next, ...history.urls.filter((e) => e.url !== next.url)]),
  };
}

/**
 * Gives one opened web page a user name (empty clears it, falling back to the
 * derived title). It only touches the name: the entry keeps its place and
 * timestamp — renaming is not "opening again".
 */
export function renameUrlEntry(history: StudyHistory, url: string, name: string): StudyHistory {
  const trimmed = name.trim();
  if (!history.urls.some((e) => e.url === url)) return history;
  return {
    ...history,
    urls: history.urls.map((entry) => {
      if (entry.url !== url) return entry;
      if (trimmed) return { ...entry, name: trimmed };
      // Clearing drops the field instead of storing an empty string: an
      // absent name is the one representation of "no name yet".
      return { url: entry.url, title: entry.title, at: entry.at };
    }),
  };
}

/**
 * Drops one opened web page from the history. Only the list entry: the
 * material's own files (annotations, agent sessions) live in the vault and are
 * removed by the backend's material delete, which the caller runs first.
 */
export function removeUrlEntry(history: StudyHistory, url: string): StudyHistory {
  const urls = history.urls.filter((e) => e.url !== url);
  return urls.length === history.urls.length ? history : { ...history, urls };
}

/**
 * Moves/reinserts the opened weread book at the head of the list. The same
 * book is reported twice per session (route change, then title extraction
 * finishing) — dedup by url keeps one row and the later, better title wins.
 */
export function pushWereadBook(
  history: StudyHistory,
  entry: Omit<WereadBookEntry, "at"> & { at?: number },
): StudyHistory {
  const at = entry.at ?? Date.now();
  const next: WereadBookEntry = { url: entry.url, title: entry.title, at };
  return {
    ...history,
    weread: cap([next, ...history.weread.filter((e) => e.url !== next.url)]),
  };
}

// `unknown` on purpose: a hand-edited config.json is normalized at startup,
// but one malformed entry must never take the whole study pane down.
export const isUnderVault = (path: unknown, root: string) =>
  typeof path === "string" &&
  (path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`));

/**
 * PDFs of the currently open vault only (the vault itself or its content
 * state): the file commands are confined to those roots, so listing an entry
 * from another vault would only produce a dead row.
 */
export function pdfHistoryForVault(
  history: StudyHistory,
  vaultPath: string | null,
  stateDir: string | null,
): StudyPdfEntry[] {
  if (!vaultPath && !stateDir) return history.pdfs;
  return history.pdfs.filter(
    (e) =>
      (vaultPath && isUnderVault(e.path, vaultPath)) ||
      (stateDir && isUnderVault(e.path, stateDir)),
  );
}

/**
 * One row of the materials switcher: a PDF, a web page or a book, in the one
 * list the user actually switches through. It carries its own kind instead of
 * being wrapped, so the caller can open it with the same function the history
 * menu used.
 */
export type StudyMaterial =
  | ({ kind: "pdf" } & StudyPdfEntry)
  | ({ kind: "url" } & StudyUrlEntry)
  | ({ kind: "weread" } & WereadBookEntry);

/**
 * The identity of a material: opening it again must land on the same row. The
 * kind belongs to the key because a path and a URL never share a namespace.
 */
export function materialKeyOf(kind: StudyMaterial["kind"], id: string): string {
  return kind === "pdf" ? `pdf:${id}` : `url:${id}`;
}

export function materialKey(material: StudyMaterial): string {
  return materialKeyOf(material.kind, material.kind === "pdf" ? material.path : material.url);
}

/**
 * The three lists as the switcher shows them: one list ordered by the last
 * open, newest first, whatever the kind. A kind is not a section — the user
 * returns to "the thing I read before", and that thing may well be another
 * kind. PDFs are filtered by the open vault first (see
 * `pdfHistoryForVault`); a URL that an old configuration left in both the web
 * and the weread list appears once, with its newest record.
 */
export function recentMaterials(
  history: StudyHistory,
  vaultPath: string | null,
  stateDir: string | null,
): StudyMaterial[] {
  const rows: StudyMaterial[] = [
    ...pdfHistoryForVault(history, vaultPath, stateDir).map((entry) => ({
      kind: "pdf" as const,
      ...entry,
    })),
    ...history.urls.map((entry) => ({ kind: "url" as const, ...entry })),
    ...history.weread.map((entry) => ({ kind: "weread" as const, ...entry })),
  ];
  // Newest first; Array#sort is stable, so equal timestamps keep pdf → url →
  // weread order instead of shuffling between renders.
  rows.sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = materialKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The switcher's search: terms must all appear in the title, the location
 * (vault path / URL) or the kind's id. The order stays the MRU order — a
 * query narrows the list, it does not re-rank it, so "the newest match" is
 * still the first row.
 */
export function filterMaterials(
  materials: readonly StudyMaterial[],
  query: string,
): StudyMaterial[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...materials];
  return materials.filter((material) => {
    const location = material.kind === "pdf" ? material.relPath : material.url;
    const haystack = `${material.title} ${location} ${material.kind}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
