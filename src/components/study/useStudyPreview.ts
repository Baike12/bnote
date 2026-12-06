import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { pageForwardKeys } from "@/commands/keys";
import { agentApi, type StudyContent } from "@/lib/tauri";
import { type ModalKind, type Settings, useAppStore } from "@/state/appStore";
import { setWebPageTurn } from "@/study/pageTurn";
import type { MainColumn } from "@/study/layoutModel";
import { normalizePageStep } from "@/study/reading";
import { normalizeWebZoom } from "@/study/webZoom";
import {
  pageOwnsPaging,
  previewBounds,
  previewInitScript,
  readPageKeyBindings,
} from "@/study/previewScript";

/**
 * The native child webview of the middle column: the rectangle of its
 * placeholder, its visibility, the step / paging keys / forwarded keys / zoom
 * pushed into the page, and the page-turn registration.
 *
 * The webview itself is never reloaded here: the element and the page survive
 * for as long as the pane is mounted (leaving study mode parks the layout, see
 * StudyLayout).
 */
export function useStudyPreview(args: {
  content: StudyContent | null;
  previewUrl: string | null;
  settings: Settings;
  sidebarOpen: boolean;
  modal: ModalKind;
  canvasOpen: boolean;
  historyOpen: boolean;
  studyOnScreen: boolean;
  mainColumn: MainColumn;
  keymapRev: number;
}) {
  const {
    content,
    previewUrl,
    settings,
    sidebarOpen,
    modal,
    canvasOpen,
    historyOpen,
    studyOnScreen,
    mainColumn,
    keymapRev,
  } = args;
  const previewRef = useRef<HTMLDivElement>(null);
  /**
   * The re-measure entry point while mounted; null when there is no native
   * preview. `force` pushes the rectangle even when it equals the last one —
   * coming back from a parked layout (see StudyLayout) the pane moved, and the
   * page has to be placed before it is shown again.
   */
  const previewSyncRef = useRef<((force?: boolean) => void) | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // The web page embedded in the middle column: report the rectangle of the
  // placeholder element to the backend and keep it in sync when it changes.
  // Size changes are caught by a ResizeObserver (dragging the content
  // divider, the window narrowing until the middle column shrinks, the
  // bookmarks bar toggling; in Tauri a native child webview is mounted and
  // has to move along with the layout). A change that only moves without
  // resizing is not seen by the ResizeObserver (dragging the agent
  // divider): that path is covered by StudyLayout dispatching
  // `bnote:study-layout-resize` during the drag, and it is reported here on
  // the way.
  // It depends on the whole content and not on previewUrl: typing the same
  // URL again means "reload", and it is exactly the new object that makes
  // this effect run again (the previous round closes the preview first).
  // Leaving study mode does **not** run the cleanup: the layout is parked and
  // the pane stays mounted, so the page keeps its scroll position, its SPA
  // route and whatever is playing (see the visibility effect below).
  useEffect(() => {
    const el = previewRef.current;
    if (content?.kind !== "url" || !el) return;
    const url = content.url;
    let closed = false;
    let lastKey = "";
    const sync = (create: boolean, force = false) => {
      const bounds = previewBounds(el);
      const key = `${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}`;
      if (!force && key === lastKey) return;
      lastKey = key;
      const call = create
        ? agentApi.showStudyPreview(
            url,
            bounds,
            previewInitScript(
              useAppStore.getState().settings.studyPageStep,
              useAppStore.getState().settings.studyTranslate.enabled,
            ),
          )
        : agentApi.setStudyPreviewBounds(bounds);
      void call.then(
        () => {
          if (create && !closed) setPreviewError(null);
          // A newly created webview starts at 100%: push the value from the
          // settings once more (the zoom of an existing webview is not
          // reset by a navigation, and pushing it again is idempotent).
          if (create && !closed) {
            void agentApi
              .setStudyPreviewZoom(normalizeWebZoom(useAppStore.getState().settings.studyWebZoom))
              .catch(() => {});
          }
        },
        (e: unknown) => {
          if (create && !closed) {
            setPreviewError(String(e).replace(/^[A-Z_]+:\s*/, ""));
          }
        },
      );
    };
    sync(true);
    previewSyncRef.current = () => sync(false);
    const observer = new ResizeObserver(() => sync(false));
    observer.observe(el);
    const onLayoutResize = () => sync(false);
    window.addEventListener("bnote:study-layout-resize", onLayoutResize);
    return () => {
      closed = true;
      previewSyncRef.current = null;
      observer.disconnect();
      window.removeEventListener("bnote:study-layout-resize", onLayoutResize);
      void agentApi.closeStudyPreview().catch(() => {});
    };
  }, [content]);

  // Toggling the sidebar only translates the middle column, its size is
  // unchanged and the ResizeObserver does not see it, so the coordinates are
  // reported once after the layout is committed, otherwise the native
  // webview stays at the old position. (The same holds for the three column
  // widths: the left edge of the content column follows the agent column
  // width.)
  useLayoutEffect(() => {
    previewSyncRef.current?.();
  }, [sidebarOpen, settings.studyAgentWidth]);

  // The native view always paints above the DOM, so it has to be hidden while
  // an HTML overlay like the settings or the palette is open, and shown again
  // when it closes. The canvas is the same: a fullscreen overlay that must
  // not be covered by the native view while it is open.
  //
  // The parked shape counts as an overlay as well: while study mode is not on
  // screen the pane stays mounted (that is what keeps the page alive) but the
  // parked layout sits at a different offset, so the page is placed once more
  // before it is shown — otherwise it would flash at the previous column
  // position for a frame. The page itself is never reloaded here: the webview
  // survives the whole time.
  useEffect(() => {
    if (!previewUrl) return;
    // The history dropdown has to be hidden as well: it is a DOM overlay and
    // the native web view always paints above the DOM, so the lower half of
    // the dropdown would be covered by the page.
    const show = studyOnScreen && modal === null && !canvasOpen && !historyOpen;
    if (show) previewSyncRef.current?.(true);
    void agentApi.setStudyPreviewVisible(show).catch(() => {});
  }, [previewUrl, modal, canvasOpen, historyOpen, studyOnScreen]);

  // The step and the paging keys are pushed to the in-page runtime (both
  // the keyboard paging and the dimming of the upper half use it). While the
  // settings modal is open the native view is hidden, so they are pushed
  // again after it closed, including the just changed keybindings.
  // On the first creation a command may arrive before the webview is ready;
  // the load event pushes them once more.
  //
  // `mainColumn` and the mode are what make the page the page-turn target (or
  // take that away: the assistant or the notes column in the middle, or study
  // mode parked behind another shape). From that moment the page is pushed
  // empty key lists and the keys are forwarded instead (the next effect).
  useEffect(() => {
    if (!previewUrl || modal !== null) return;
    const keys = readPageKeyBindings();
    void agentApi
      .setStudyPreviewReadStep(normalizePageStep(settings.studyPageStep))
      .catch(() => {});
    void agentApi.setStudyPreviewReadKeys(keys.prev, keys.next).catch(() => {});
  }, [previewUrl, settings.studyPageStep, modal, mainColumn, studyOnScreen]);

  // The forwarded keys follow the configuration: when the "reading area ->
  // Agent / notes area" key is changed in the settings, the in-page runtime
  // switches to the new key right away, without reloading the page. The
  // paging keys join the list while the page is not the page-turn target.
  useEffect(() => {
    if (!previewUrl || modal !== null) return;
    void agentApi.setStudyPreviewShortcuts(pageForwardKeys(!pageOwnsPaging())).catch(() => {});
  }, [previewUrl, modal, keymapRev, mainColumn, studyOnScreen]);

  // Web zoom: the settings are the only writer (the toolbar button and the
  // command only write the settings), here the value is pushed to the native
  // view. It is pushed once more when a webview is created and after every
  // navigation.
  const webZoom = normalizeWebZoom(settings.studyWebZoom);
  useEffect(() => {
    if (!previewUrl) return;
    void agentApi.setStudyPreviewZoom(webZoom).catch(() => {});
  }, [previewUrl, webZoom]);

  // Where the paging of the web reader lands: while the content column holds
  // the middle, the page turns its own pages — locally when the focus is
  // inside it (a native child webview's keys do not bubble up), through here
  // when the focus is in the main window (the toolbar, a note). When the
  // assistant column takes the middle, the resolver never asks this slot: the
  // middle column is the assistant conversation, and the page forwards the
  // keys (see pageForwardKeys).
  useEffect(() => {
    if (content?.kind !== "url") return;
    setWebPageTurn({
      canFlip: () => true,
      prev: () => {
        void agentApi.scrollStudyPreview(-1).catch(() => {});
      },
      next: () => {
        void agentApi.scrollStudyPreview(1).catch(() => {});
      },
    });
    return () => setWebPageTurn(null);
  }, [content]);

  return { previewRef, previewError, webZoom };
}
