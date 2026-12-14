import { openUrl } from "@tauri-apps/plugin-opener";
import { fileUrlFromPath } from "@/study/webUrl";
import { resolveProjectPath } from "@/code/webTabs";
import { useCodeStore } from "@/code/store";
import { useAppStore } from "@/state/appStore";

/**
 * A link clicked inside an agent reply.
 *
 * Code mode has a browser (the web pane), so an http(s) link or a local HTML
 * path opens there — the same split VS Code uses for localhost links: the
 * page is what the user is working on, not a detour through the system
 * browser. Every other mode keeps the plain behaviour and hands the URL to
 * the system browser.
 *
 * A local path is resolved against the open code project (that is the
 * directory the agent's file tools write into); the reply only carries the
 * relative path it printed.
 */
export function openAgentLink(anchor: HTMLAnchorElement): boolean {
  const rawPath = anchor.dataset.bnoteFile ?? "";
  const href = anchor.getAttribute("href") ?? "";
  const root = useCodeStore.getState().project?.root ?? null;
  // A relative path has no meaning without the project it was written in.
  const url = rawPath
    ? rawPath.startsWith("/") || root
      ? fileUrlFromPath(resolveProjectPath(root, rawPath))
      : ""
    : /^(https?:\/\/|file:)/i.test(href)
      ? href
      : "";
  if (!url) return false;

  if (useAppStore.getState().mode === "code") {
    useCodeStore.getState().openWebTab(url);
    return true;
  }
  // Not code mode: the link leaves the app, exactly as a note's external link
  // does. A local HTML path still opens (in the default browser).
  void openUrl(url).catch((e) => console.warn("[agent] opening a link failed", e));
  return true;
}
