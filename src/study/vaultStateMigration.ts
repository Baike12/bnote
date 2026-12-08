import { api } from "@/lib/tauri";
import type { PersistedConfig } from "@/state/persist";
import type { StudyHistory } from "./history";
import { homeDotPath, stateDotPath } from "./vaultJson";

/**
 * One-time rewrite of the on-disk pointers that used to live under
 * `<vault>/.bnote` after the home moved to `~/.bnote`.
 *
 * The Rust migration moves the files (`<vault>/.bnote/<rel>` to the vault's
 * content state or to the home), but the files themselves still hold absolute
 * paths from the old layout:
 *
 * - `daily-links.json`: `links[].srcPath` (the board file);
 * - `daily-footprints.json`: the keys of `baselines` and of each day's history;
 * - `read-positions.json`: the keys of `pdfs` (vault-relative doc keys).
 *
 * Every rewrite is idempotent and keyed off one marker file in the content
 * state, so it runs once per vault. A path that no longer starts with the old
 * prefix is left alone.
 */

/** Entries that belong to one vault's content state (mirrors Rust's `VAULT_STATE_ENTRIES`). */
const CONTENT_STATE_ENTRIES = new Set([
  "materials",
  "projects-manager",
  "daily-links.json",
  "daily-footprints.json",
  "read-positions.json",
  "b-todo",
  "pdf-annotations",
  "web-annotations",
]);

const MARKER = ".from-vault-v2";

function oldPrefix(vaultPath: string): string {
  return `${vaultPath.replace(/\/+$/, "")}/.bnote/`;
}

/**
 * Where an absolute path under `<vault>/.bnote/` lives now: the content-state
 * entries under the state directory, everything else at the home root. Null
 * when the path is not an old home path.
 */
export function relocateOldPath(
  path: unknown,
  vaultPath: string,
  stateDir: string,
  homePath: string,
): string | null {
  if (typeof path !== "string") return null;
  const prefix = oldPrefix(vaultPath);
  if (!path.startsWith(prefix)) return null;
  const rel = path.slice(prefix.length);
  const top = rel.split("/")[0] ?? "";
  return CONTENT_STATE_ENTRIES.has(top) ? stateDotPath(stateDir, rel) : homeDotPath(homePath, rel);
}

/** Old read-position doc keys were vault-relative (`.bnote/materials/...`). */
function relocateDocKey(key: string): string | null {
  if (!key.startsWith(".bnote/")) return null;
  const rel = key.slice(".bnote/".length);
  const top = rel.split("/")[0] ?? "";
  return CONTENT_STATE_ENTRIES.has(top) ? rel : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapKeys(
  record: unknown,
  map: (key: string) => string | null,
): Record<string, unknown> | null {
  if (!isRecord(record)) return null;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const moved = map(key);
    if (moved !== null && moved !== key) changed = true;
    next[moved ?? key] = value;
  }
  return changed ? next : null;
}

function rewriteLinks(raw: unknown, relocate: (path: unknown) => string | null): boolean {
  if (!isRecord(raw) || !Array.isArray(raw.links)) return false;
  let changed = false;
  for (const link of raw.links) {
    if (!isRecord(link)) continue;
    const moved = relocate(link.srcPath);
    if (moved && moved !== link.srcPath) {
      link.srcPath = moved;
      changed = true;
    }
  }
  return changed;
}

function rewriteFootprints(raw: unknown, relocate: (path: unknown) => string | null): boolean {
  if (!isRecord(raw)) return false;
  let changed = false;
  const baselines = mapKeys(raw.baselines, (key) => relocate(key));
  if (baselines) {
    raw.baselines = baselines;
    changed = true;
  }
  if (isRecord(raw.history)) {
    for (const day of Object.keys(raw.history)) {
      const files = mapKeys(raw.history[day], (key) => relocate(key));
      if (files) {
        raw.history[day] = files;
        changed = true;
      }
    }
  }
  return changed;
}

function rewriteReadPositions(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const pdfs = mapKeys(raw.pdfs, relocateDocKey);
  if (!pdfs) return false;
  raw.pdfs = pdfs;
  return true;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await api.readFile(path));
  } catch {
    return null;
  }
}

/**
 * Rewrites the three JSON files once per vault. Missing files are fine (the
 * vault may never have used that feature); a failure leaves the marker
 * unwritten so the next open retries.
 */
export async function migrateVaultStateRefs(
  vaultPath: string,
  stateDir: string,
  homePath: string,
): Promise<void> {
  const marker = stateDotPath(stateDir, MARKER);
  try {
    await api.readFile(marker);
    return;
  } catch {
    // No marker: first open since the move.
  }
  const relocate = (path: unknown) => relocateOldPath(path, vaultPath, stateDir, homePath);
  const files: [string, (raw: unknown) => boolean][] = [
    ["daily-links.json", (raw) => rewriteLinks(raw, relocate)],
    ["daily-footprints.json", (raw) => rewriteFootprints(raw, relocate)],
    ["read-positions.json", rewriteReadPositions],
  ];
  for (const [name, rewrite] of files) {
    const path = stateDotPath(stateDir, name);
    const raw = await readJson(path);
    if (raw === null) continue;
    if (!rewrite(raw)) continue;
    try {
      await api.writeFile(path, JSON.stringify(raw));
    } catch (e) {
      console.warn(`[home migration] rewrite ${name} failed`, e);
      return;
    }
  }
  try {
    await api.writeFile(marker, "");
  } catch (e) {
    console.warn("[home migration] marker write failed", e);
  }
}

function rewriteHistory(
  history: StudyHistory | undefined,
  relocate: (path: unknown) => string | null,
): StudyHistory | undefined {
  if (!history?.pdfs?.length) return history;
  let changed = false;
  const pdfs = history.pdfs.map((entry) => {
    const path = relocate(entry.path);
    if (!path || path === entry.path) return entry;
    changed = true;
    const relPath = entry.relPath.startsWith(".bnote/")
      ? entry.relPath.slice(".bnote/".length)
      : entry.relPath;
    return { ...entry, path, relPath };
  });
  return changed ? { ...history, pdfs } : history;
}

/**
 * Rewrites the absolute paths in the persisted app config (app data, not the
 * home): study history, the study material being read, the last file per
 * vault, recent files and cursor positions. Returns the same object when
 * nothing moved.
 */
export function rewritePersistedConfigPaths(
  config: PersistedConfig,
  vaultPath: string,
  stateDir: string,
  homePath: string,
): PersistedConfig {
  const relocate = (path: unknown) => relocateOldPath(path, vaultPath, stateDir, homePath);
  let changed = false;
  const next: PersistedConfig = { ...config };

  const history = rewriteHistory(config.studyHistory, relocate);
  if (history !== config.studyHistory) {
    next.studyHistory = history;
    changed = true;
  }

  const content = config.studyContent;
  if (content?.kind === "pdf") {
    const path = relocate(content.path);
    if (path && path !== content.path) {
      next.studyContent = { ...content, path };
      changed = true;
    }
  }

  if (config.lastFile) {
    const path = relocate(config.lastFile);
    if (path) {
      next.lastFile = path;
      changed = true;
    }
  }

  if (config.lastFileByVault) {
    const map: Record<string, string> = {};
    for (const [vault, file] of Object.entries(config.lastFileByVault)) {
      map[vault] = relocate(file) ?? file;
    }
    if (Object.entries(map).some(([vault, file]) => config.lastFileByVault?.[vault] !== file)) {
      next.lastFileByVault = map;
      changed = true;
    }
  }

  if (config.recentFiles?.length) {
    const files = config.recentFiles.map((file) => relocate(file) ?? file);
    if (files.some((file, i) => file !== config.recentFiles?.[i])) {
      next.recentFiles = files;
      changed = true;
    }
  }

  if (config.cursorPositions) {
    const positions = { ...config.cursorPositions };
    let moved = false;
    for (const [path, pos] of Object.entries(config.cursorPositions)) {
      const target = relocate(path);
      if (!target) continue;
      delete positions[path];
      positions[target] = pos;
      moved = true;
    }
    if (moved) {
      next.cursorPositions = positions;
      changed = true;
    }
  }

  return changed ? next : config;
}
