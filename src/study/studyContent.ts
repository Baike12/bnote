import type { StudyContent } from "@/lib/tauri";
import { isUnderVault, materialKeyOf } from "./history";
import { isWereadReaderUrl, isWereadUrl } from "./weread";

/**
 * The material open in study mode's middle column: the copy persisted in
 * config.json and the rule for restoring it.
 *
 * While the app runs, `appStore.studyContent` is the single owner. This module
 * only validates the copy read back from disk (a config can be hand-edited or
 * older) and decides what can be reopened — the reading position, annotations
 * and the material's agent sessions all restore by themselves once the
 * material is open, so nothing else has to be persisted.
 */

/** The WeRead book being read (its reader route, not the shelf entry). */
export interface PersistedWereadBook {
  url: string;
  title: string;
}

/** The protocols a persisted page may carry. A hand-edited `javascript:` (or
 *  any other scheme) would be loaded into the native child webview, so only
 *  the shapes the "open page" box itself produces are accepted. */
const PAGE_PROTOCOLS = new Set(["http:", "https:", "file:"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function pageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return PAGE_PROTOCOLS.has(new URL(raw).protocol) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Validates the persisted material. Anything that does not have a complete
 * shape (kind + identity + title) is dropped instead of being opened: a
 * malformed config must never take the study pane down at startup.
 */
export function normalizePersistedStudyContent(raw: unknown): StudyContent | null {
  if (!isRecord(raw)) return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return null;
  if (raw.kind === "pdf") {
    const path = typeof raw.path === "string" ? raw.path : "";
    return path ? { kind: "pdf", path, title } : null;
  }
  if (raw.kind === "url") {
    const url = pageUrl(raw.url);
    return url ? { kind: "url", url, title } : null;
  }
  return null;
}

/** Only a reader route names a book; the shelf / store pages do not. */
export function normalizePersistedWereadBook(raw: unknown): PersistedWereadBook | null {
  if (!isRecord(raw)) return null;
  const url = typeof raw.url === "string" ? raw.url : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || !isWereadReaderUrl(url)) return null;
  return { url, title };
}

/**
 * The material to reopen when study mode comes on screen, or null when there
 * is nothing to restore.
 *
 * - A PDF is read through a confined `read_file_base64` (the vault or its
 *   content state), so one outside both can only produce a dead reader: it is
 *   not restored after the vault was switched.
 * - Web pages are vault independent and restore as they are.
 * - WeRead restores the book being read, not the shelf it was opened from:
 *   the material's agent sessions and annotations are scoped to the book.
 */
export function resolveRestoredStudyContent(
  rawContent: unknown,
  rawBook: unknown,
  vaultPath: string | null,
  stateDir: string | null,
): StudyContent | null {
  const content = normalizePersistedStudyContent(rawContent);
  if (!content) return null;
  if (content.kind === "pdf") {
    const underVault = vaultPath && isUnderVault(content.path, vaultPath);
    const underState = stateDir && isUnderVault(content.path, stateDir);
    return underVault || underState ? content : null;
  }
  if (!isWereadUrl(content.url)) return content;
  const book = normalizePersistedWereadBook(rawBook);
  return book ? { kind: "url", url: book.url, title: book.title } : content;
}

/**
 * The identity of the material in the middle column, in the same shape the
 * materials list uses (`history.materialKeyOf`). While a book is open from the
 * bookshelf, content.url stays the shelf; the route the page reported is the
 * identity of the book on screen.
 */
export function currentMaterialKey(
  content: StudyContent | null,
  wereadBook: { url: string } | null,
): string | null {
  if (content?.kind === "pdf") return materialKeyOf("pdf", content.path);
  if (content?.kind === "url") {
    const id = isWereadUrl(content.url) && wereadBook ? wereadBook.url : content.url;
    return materialKeyOf("url", id);
  }
  return null;
}
