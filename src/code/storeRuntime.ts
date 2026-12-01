import { useAppStore } from "@/state/appStore";
import type { CodeProjectInfo } from "./types";
import type { CodeState } from "./storeTypes";

export function syncProjectRef(info: CodeProjectInfo | null): void {
  useAppStore.getState().setCodeProject(info ? { path: info.root, title: info.name } : null);
}

const lspDocs = new Map<string, { language: string; text: string }>();

function lspDocKey(root: string, path: string): string {
  return `${root}\u0000${path}`;
}

/** Drop the records of one language (its server was started, stopped or died). */
function clearLspDocsOf(language: string): void {
  for (const [key, record] of [...lspDocs]) {
    if (record.language === language) lspDocs.delete(key);
  }
}

/** Drop the whole language-server record cache (a server or project was replaced). */
export function clearLspDocs(): void {
  lspDocs.clear();
}

/** Forget one document's acknowledged text (the editor removed it, or it changed identity). */
export function deleteLspDoc(root: string, path: string): void {
  lspDocs.delete(lspDocKey(root, path));
}

/** The text the server acknowledged for this document, if any. */
export function lspDocText(root: string, path: string): string | undefined {
  return lspDocs.get(lspDocKey(root, path))?.text;
}

/** Record the text a didChange carried for this document. */
export function setLspDoc(root: string, path: string, language: string, text: string): void {
  lspDocs.set(lspDocKey(root, path), { language, text });
}

export { clearLspDocsOf };

/**
 * Re-reads every expanded lazy row after the tree was replaced by a fresh
 * scan: the fold state survives, but the loaded levels do not, and an expanded
 * `node_modules` would render as an empty folder until it is toggled twice.
 */
export function reloadLazyDirs(get: () => CodeState): void {
  const state = get();
  for (const dir of state.expandedDirs) {
    const entry = state.project?.tree.entries.find((e) => e.path === dir);
    if (entry?.isDir && entry.lazy) void state.loadTreeDir(dir);
  }
}

/**
 * Guess the indent unit from the content (the first indented line among the
 * first few lines).
 *
 * Returns **what actually gets written into the text**: a tab-indented file
 * returns `"\t"`, a space-indented file returns the matching number of
 * spaces. It feeds two places: `indentUnit` (what Enter / Tab really insert)
 * and `tabSize` (how wide one tab draws). A width without a unit would make
 * Enter insert 2 spaces in a 4-space project, mixing two indent styles in one
 * file.
 */
export function detectIndent(content: string): string {
  const lines = content.split("\n").slice(0, 200);
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    if (indent.length === 0) continue;
    if (indent.includes("\t")) return "\t"; // Tab indentation: one tab per level
    return " ".repeat(Math.min(indent.length, 8));
  }
  return "  ";
}

/** Whether this file has unsaved changes. */
export function isDirty(state: CodeState, path: string): boolean {
  const file = state.files[path];
  return !!file && file.content !== file.saved;
}
