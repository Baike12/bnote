/**
 * The code-mode web pane's tab model and address parsing.
 *
 * Pure list/string work so the store stays the only writer and the rules are
 * locked by unit tests: which tab is active after a close, what a typed
 * address means, and whether a file change of the open project belongs to the
 * page on screen (that answer drives the live reload).
 */

import { fileName, joinPath } from "@/lib/path";
import { fileUrlFromPath } from "@/study/webUrl";

/** One browser tab: a URL and the title the page reports. */
export interface WebTab {
  id: number;
  /** Empty until the address bar is submitted: a fresh tab is a blank page. */
  url: string;
  /** The page's own title; the display falls back to the URL. */
  title: string;
}

/**
 * How many tabs the pane keeps. Each tab is a native WKWebView (tens of MB),
 * so the cap is a memory bound, not a UI preference.
 */
export const MAX_WEB_TABS = 8;

/** Webview label of a tab; the backend validates the same shape. */
export function webTabLabel(id: number): string {
  return `code-preview-${id}`;
}

/** The tab id a webview label names, or null for any other label. */
export function webTabIdFromLabel(label: string): number | null {
  const match = /^code-preview-(\d+)$/.exec(label);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The tab strip text: the page title, else the file name, else the URL. */
export function webTabTitle(tab: WebTab): string {
  if (tab.title.trim()) return tab.title.trim();
  if (!tab.url) return "新标签页";
  return filePathOf(tab.url)?.split("/").pop() || tab.url;
}

/** The next free id (ids only grow, so a closed tab's view can never be reused). */
export function nextWebTabId(tabs: WebTab[]): number {
  return tabs.reduce((max, tab) => Math.max(max, tab.id), 0) + 1;
}

/** Adds a tab unless the cap is reached; returns the list unchanged at the cap. */
export function addWebTab(tabs: WebTab[], tab: WebTab): WebTab[] {
  if (tabs.length >= MAX_WEB_TABS) return tabs;
  return [...tabs, tab];
}

/**
 * Closes one tab and picks the neighbor that takes the keyboard: the tab to
 * its right, else the one to its left. Closing the last tab leaves no active
 * tab (the pane shows its empty state).
 */
export function closeWebTabState(
  tabs: WebTab[],
  activeId: number | null,
  id: number,
): { tabs: WebTab[]; activeId: number | null } {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return { tabs, activeId };
  const remaining = tabs.filter((tab) => tab.id !== id);
  if (activeId !== id) return { tabs: remaining, activeId };
  const next = remaining[Math.min(index, remaining.length - 1)];
  return { tabs: remaining, activeId: next ? next.id : null };
}

/** Replaces one tab's URL (address bar, in-page navigation). */
export function setWebTabUrl(tabs: WebTab[], id: number, url: string): WebTab[] {
  return tabs.map((tab) => (tab.id === id ? { ...tab, url } : tab));
}

/** Replaces one tab's title; `null` keeps the old one (an empty document title). */
export function setWebTabTitle(tabs: WebTab[], id: number, title: string): WebTab[] {
  return tabs.map((tab) => (tab.id === id ? { ...tab, title } : tab));
}

/** Whether a URL names a local file (the only ones the live reload watches). */
export function isFileUrl(url: string): boolean {
  return /^file:/i.test(url);
}

/**
 * The filesystem path of a `file://` URL (query and fragment dropped, percent
 * escapes decoded), or null for anything else.
 */
export function filePathOf(url: string): string | null {
  if (!isFileUrl(url)) return null;
  try {
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname);
    // `file:///Users/a/b.html` -> `/Users/a/b.html`; a Windows drive path is
    // not a target on this app, so the leading slash is always kept.
    return path;
  } catch {
    return null;
  }
}

/**
 * Resolve a path written in a link or typed into the address bar against the
 * open project: an absolute path is kept, a relative one is joined to the
 * root, `.`/`..` segments are folded.
 */
export function resolveProjectPath(root: string | null, path: string): string {
  const base = path.startsWith("/") || !root ? path : joinPath(root, path);
  const parts: string[] = [];
  for (const segment of base.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `/${parts.join("/")}`;
}

/** The address bar's verdict: what to navigate to, or null for an empty box. */
export interface WebAddress {
  url: string;
  /** `file` pages are watched for changes; `url` pages reload through their server. */
  kind: "file" | "url";
}

const HTML_RE = /\.html?$/i;

/**
 * Turn typed address-bar text into a URL.
 *
 * - `http(s)://` / `file://` pass through (a `file:` URL is canonicalized);
 * - an absolute path or a path-like relative one (contains `/`, or ends in
 *   `.html`) resolves against the project root and becomes a `file://` URL;
 * - `localhost:5173`, `127.0.0.1:3000`, `*.localhost` get `http://` (a dev
 *   server never runs TLS by default);
 * - anything else is a host and gets `https://`.
 */
export function parseWebAddress(input: string, root: string | null): WebAddress | null {
  const text = input.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return { url: text, kind: "url" };
  if (/^file:/i.test(text)) {
    try {
      const parsed = new URL(text);
      return {
        url: `file://${parsed.pathname}${parsed.search}${parsed.hash}`,
        kind: "file",
      };
    } catch {
      return null;
    }
  }
  if (
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text) ||
    /^[\w.-]+\.localhost(:\d+)?(\/|$)/i.test(text)
  ) {
    return { url: `http://${text}`, kind: "url" };
  }
  const asFile = (): WebAddress | null => {
    // A relative path is only meaningful against the open project.
    if (!text.startsWith("/") && !root) return null;
    return { url: fileUrlFromPath(resolveProjectPath(root, text)), kind: "file" };
  };
  if (HTML_RE.test(text)) return asFile();
  if (text.startsWith("/") || text.startsWith("./") || text.startsWith("../")) return asFile();
  const first = text.split("/")[0];
  const looksLikeHost = /^[\w-]+(\.[\w-]+)+$/.test(first);
  if (text.includes("/")) {
    // `example.com/docs`: a host with a path, not a project file (an HTML
    // file was handled above; anything else is not previewable).
    return looksLikeHost ? { url: `https://${text}`, kind: "url" } : null;
  }
  if (looksLikeHost) return { url: `https://${text}`, kind: "url" };
  return null;
}

/**
 * Whether a watcher flush touched the local file a tab is showing.
 *
 * A write in place arrives in `changed`; an atomic save (temp file + rename,
 * what most editors and some agents do) arrives as `removed` + `added`, so
 * all three lists count.
 */
export function fileTabTouched(
  url: string,
  root: string | null,
  change: { changed: string[]; removed: string[]; added: string[] },
): boolean {
  const path = filePathOf(url);
  if (!path) return false;
  const targets = new Set(change.changed.concat(change.removed, change.added));
  if (targets.size === 0) return false;
  for (const rel of targets) {
    if (resolveProjectPath(root, rel) === path) return true;
  }
  return false;
}

/** The file name of a tab's URL, for the compact tab strip and logs. */
export function webTabName(url: string): string {
  const path = filePathOf(url);
  if (path) return fileName(path);
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}
