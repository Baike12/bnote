import { bindingsForCommand, formatBinding, pageForwardKeys } from "@/commands/keys";
import type { PreviewBounds } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { ensureMaterial } from "@/study/materials";
import { pageTurnTarget } from "@/study/pageTurn";
import { normalizePageStep } from "@/study/reading";
import { WEB_ANNOTATION_SCRIPT } from "@/study/webAnnotations";
import { WEREAD_SCRIPT } from "@/study/weread";

/**
 * Material directory for a web page / weread book: the title is the best of
 * "the book currently being read -> the title known from the history"
 * (the directory name is only used when the entry is registered the first
 * time, after that the backend registry fixes it).
 */
export async function urlMaterialDir(vaultRoot: string, url: string): Promise<string | null> {
  const state = useAppStore.getState();
  const book = state.studyWereadBook;
  const title =
    book && book.url === url
      ? book.title
      : (state.studyHistory.weread.find((e) => e.url === url)?.title ?? "");
  const info = await ensureMaterial(vaultRoot, { kind: "url", url, title });
  return info?.relDir ?? null;
}

/**
 * Whether the web page turns its own pages right now: it does while the
 * content column holds the middle. Once the assistant column takes the
 * middle, the same keys belong to the assistant conversation, and the page
 * forwards them instead of scrolling itself (see pageForwardKeys).
 */
export function pageOwnsPaging(): boolean {
  return pageTurnTarget() === "content";
}

/** The paging bindings of the command layer; the in-page runtime matches these keys when the web page has the focus. */
export function readPageKeyBindings() {
  if (!pageOwnsPaging()) return { prev: [], next: [] };
  return {
    prev: bindingsForCommand("view.page-prev"),
    next: bindingsForCommand("view.page-next"),
  };
}

/** The shortcut in a toolbar tooltip follows the current binding (after a rebinding in the settings the tooltip does not lie). */
export function bindingLabel(id: string): string {
  const [first] = bindingsForCommand(id, "reading");
  return first ? formatBinding(first) : "未绑定";
}

/**
 * The init script = the annotation runtime + the step / paging keys /
 * forwarded keys that take effect on the first paint + the weread runtime
 * (it is reinstalled on every navigation; the weread runtime gates itself by
 * hostname at its start, so other sites pay nothing).
 */
export function previewInitScript(step: number, translate: boolean): string {
  const keys = readPageKeyBindings();
  return [
    WEB_ANNOTATION_SCRIPT,
    `window.__bnoteAnno && window.__bnoteAnno.setStep(${normalizePageStep(step)});`,
    `window.__bnoteAnno && window.__bnoteAnno.setTranslate(${translate});`,
    `window.__bnoteReader && window.__bnoteReader.setKeys(${JSON.stringify(
      keys.prev,
    )}, ${JSON.stringify(keys.next)});`,
    `window.__bnoteReader && window.__bnoteReader.setHostKeys(${JSON.stringify(
      pageForwardKeys(!pageOwnsPaging()),
    )});`,
    WEREAD_SCRIPT,
  ].join("\n");
}

/**
 * The rectangle of the placeholder element, converted into the logical pixel
 * coordinates the backend expects.
 *
 * The top left of the window content area is the origin of the DOM viewport
 * (the title bar is an overlay style and the content area fills the whole
 * window), so the viewport coordinates of `getBoundingClientRect()` can be
 * used as window coordinates directly.
 */
export function previewBounds(el: HTMLElement): PreviewBounds {
  const rect = el.getBoundingClientRect();
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}
