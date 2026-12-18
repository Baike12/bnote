import { agentApi, type MaterialInfo, type StudyContent } from "@/lib/tauri";
import { vaultRelPath } from "@/lib/path";
import { stateDotPath } from "./vaultJson";

/**
 * Where study materials are stored on disk
 * (`<home>/vaults/<key>/materials/<kind>/<dir>/` — the vault's content state).
 *
 * The backend generates the directory name with `pinyin_pro` and registers it
 * in `materials/index.json`, so the same material always lands in the
 * same directory — a title filled in later or a rename never forks the
 * annotations / session into two places. The front end only caches the
 * "material identity -> directory" resolution and never builds the name itself.
 *
 * Identity: PDFs use the absolute path (the backend converts it to a
 * state-relative path), web pages / WeRead use the URL.
 */
const inflight = new Map<string, Promise<MaterialInfo | null>>();

/** Material identity (same rules as the backend's `identity()`): a trailing slash is ignored in URLs. */
export function studyIdentity(content: StudyContent): string {
  if (content.kind === "pdf") return `pdf:${content.path}`;
  return `url:${content.url.replace(/\/+$/, "")}`;
}

export function materialCacheKey(stateDir: string, content: StudyContent): string {
  return `${stateDir}\u0000${studyIdentity(content)}`;
}

/**
 * Resolve / create the material directory. Returns null on failure (browser
 * harness, no vault, an older backend); annotations and sessions are then not
 * persisted.
 */
export function ensureMaterial(
  stateDir: string,
  content: StudyContent,
): Promise<MaterialInfo | null> {
  const key = materialCacheKey(stateDir, content);
  const hit = inflight.get(key);
  if (hit) return hit;
  const pending = agentApi.materialEnsure(content).catch(() => null);
  inflight.set(key, pending);
  // A failure is not cached permanently: the next open still gets a chance to create the directory.
  void pending.then((info) => {
    if (!info && inflight.get(key) === pending) inflight.delete(key);
  });
  return pending;
}

/** Absolute path of the material directory (`<state dir>/<relDir>`). */
export function materialAbsDir(stateDir: string, relDir: string): string {
  return stateDotPath(stateDir, relDir);
}

/**
 * Absolute path of one session transcript. Materials live in the vault's
 * content state; creative and invest records live in the agent home, so the
 * caller passes the matching root (see `sessionRecordRoot`).
 */
export function sessionFilePath(root: string, relDir: string, id: string): string {
  return `${materialAbsDir(root, relDir)}/sessions/${id}.jsonl`;
}

/**
 * Whether a material's session records live in the agent home (`~/.bnote`)
 * instead of this vault's content state. Creative and invest records sit
 * beside their own data (`~/.bnote/creative`, `~/.bnote/invest/<dir>`, where
 * the scope notes are), and the Rust session commands resolve those namespaces
 * against the home root — writing them under the vault state hides them from
 * the history list.
 */
export function sessionRecordsInHome(relDir: string): boolean {
  return relDir === "creative" || relDir.startsWith("invest/");
}

/** The directory a material's session records hang under (null = no root yet). */
export function sessionRecordRoot(
  relDir: string,
  vaultStatePath: string | null,
  homePath: string | null,
): string | null {
  return sessionRecordsInHome(relDir) ? homePath : vaultStatePath;
}

/**
 * The identity a reading position / annotation is keyed by: state-relative
 * (`materials/pdfs/<dir>/<file>`) for a PDF in this vault's content state, the
 * vault-relative path for a legacy PDF still in the vault.
 */
export function studyDocKey(
  path: string,
  vaultPath: string | null,
  stateDir: string | null,
): string {
  if (stateDir) {
    const rel = vaultRelPath(path, stateDir);
    if (rel !== path) return rel;
  }
  return vaultPath ? vaultRelPath(path, vaultPath) : path;
}
