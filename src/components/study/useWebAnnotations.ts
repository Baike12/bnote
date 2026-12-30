import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { pageForwardKeys } from "@/commands/keys";
import { resolveBoundCommand, runBoundKey, setActiveKeyRegion } from "@/commands/globalKeys";
import { registerHighlightSurface } from "@/app/highlightTool";
import { agentApi, type StudyContent } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { needsMainWebviewFocus } from "@/study/previewFocus";
import { normalizePageStep } from "@/study/reading";
import { normalizeWebZoom } from "@/study/webZoom";
import {
  flushWebAnnotations,
  loadWebAnnotations,
  normalizeWebAnnotations,
  saveWebAnnotations,
  type WebAnnotationKind,
} from "@/study/webAnnotations";
import {
  isWereadUrl,
  normalizeWereadRoute,
  wereadFallbackTitle,
  type WereadRoutePayload,
} from "@/study/weread";
import { pageOwnsPaging, readPageKeyBindings, urlMaterialDir } from "@/study/previewScript";

/**
 * The main-window side of the embedded web page: the annotation tool, the
 * events the page writes back (annotations, the weread route, forwarded keys),
 * the translation switch, and the flush of the annotation file on unload.
 *
 * The page runtime runs inside the native child webview; this hook is what
 * keeps the main window the single writer of the tool state and the vault
 * annotation file.
 */
export function useWebAnnotations(args: {
  content: StudyContent | null;
  previewUrl: string | null;
  translateEnabled: boolean;
  setActiveWeread: (route: WereadRoutePayload | null) => void;
}) {
  const { content, previewUrl, translateEnabled, setActiveWeread } = args;
  /** The web annotation tool: highlight / text annotation; null = plain reading. */
  const [webTool, setWebTool] = useState<WebAnnotationKind | null>(null);
  const webToolRef = useRef<WebAnnotationKind | null>(null);

  /** Switching the web annotation tool: the state lives in the main window, the page only executes it (single writer). */
  const toggleWebTool = useCallback((tool: WebAnnotationKind) => {
    const next = webToolRef.current === tool ? null : tool;
    webToolRef.current = next;
    setWebTool(next);
    void agentApi.setStudyPreviewAnnotationMode(next).catch(() => {});
  }, []);

  // The global highlight shortcut (⌘Esc) targets the web page in the reading
  // region while a URL is open; the tool state stays owned here.
  useEffect(() => {
    if (content?.kind !== "url") return;
    return registerHighlightSurface("web", {
      enabled: () => true,
      active: () => webToolRef.current === "highlight",
      toggle: () => toggleWebTool("highlight"),
    });
  }, [content, toggleWebTool]);

  // Web annotations: the page runtime writes its changes into document.title,
  // Rust turns them into Tauri events and sends them back (no remote IPC).
  // Every time the page finished loading, the annotation mode is applied
  // again and the anchors from the vault are pushed back into the page; the
  // page merges them by id and does not overwrite the data it updated
  // itself.
  useEffect(() => {
    let cancelled = false;
    const offs: Array<() => void> = [];
    const subscribe = <T>(name: string, handler: (payload: T) => void) => {
      void listen<T>(name, (event) => handler(event.payload))
        .then((off) => {
          if (cancelled) off();
          else offs.push(off);
        })
        .catch(() => {
          // Browser mode has no native web preview, so these events never arrive.
        });
    };

    subscribe<string>("study-preview-loaded", (url) => {
      if (useAppStore.getState().studyContent?.kind !== "url") return;
      void (async () => {
        await agentApi
          .setStudyPreviewTranslate(useAppStore.getState().settings.studyTranslate.enabled)
          .catch(() => {});
        await agentApi.setStudyPreviewAnnotationMode(webToolRef.current);
        // Every navigation reinstalls the runtime in the page: the step (and
        // the upper half dimming of the page) has to be pushed again.
        // A failing step push (a navigation is in flight) must not abort the
        // annotation merge that follows.
        await agentApi
          .setStudyPreviewReadStep(normalizePageStep(useAppStore.getState().settings.studyPageStep))
          .catch(() => {});
        const keys = readPageKeyBindings();
        await agentApi.setStudyPreviewReadKeys(keys.prev, keys.next).catch(() => {});
        await agentApi.setStudyPreviewShortcuts(pageForwardKeys(!pageOwnsPaging())).catch(() => {});
        // The zoom is pushed again after the navigation: the settings are the single source of truth, the page does not keep a ratio itself.
        await agentApi
          .setStudyPreviewZoom(normalizeWebZoom(useAppStore.getState().settings.studyWebZoom))
          .catch(() => {});
        const stateDir = useAppStore.getState().vaultStatePath;
        if (!stateDir || typeof url !== "string" || !url) return;
        const dir = await urlMaterialDir(stateDir, url);
        const list = await loadWebAnnotations(stateDir, dir);
        if (list.length > 0) {
          await agentApi.mergeStudyPreviewAnnotations(url, list);
        }
      })().catch(() => {});
    });

    subscribe<{ url?: unknown; annotations?: unknown }>("study-web-annotations", (payload) => {
      const stateDir = useAppStore.getState().vaultStatePath;
      if (!stateDir || !payload || typeof payload.url !== "string") return;
      const url = payload.url;
      const list = normalizeWebAnnotations(payload.annotations);
      // The material directory has to be resolved first (this may be the first
      // write of this web page); without it the annotation is simply not
      // persisted — there is no second location.
      void urlMaterialDir(stateDir, url).then((dir) => {
        saveWebAnnotations(stateDir, url, list, dir);
      });
    });

    // The weread route: the in-page runtime writes "the book currently being
    // read" into the title channel (study/weread.ts) and Rust dispatches it
    // here by prefix. It is only handled when the current content really is
    // a weread site: a late event from before the content changed must not
    // be written into the history. The book title is the best of "title of
    // the event -> title already known from the history -> URL fallback"; the
    // first report with an empty title must not overwrite a known title.
    subscribe<unknown>("study-weread-route", (payload) => {
      const state = useAppStore.getState();
      const current = state.studyContent;
      if (!current || current.kind !== "url" || !isWereadUrl(current.url)) return;
      const route = normalizeWereadRoute(payload);
      if (!route) return;
      const known = state.studyHistory.weread.find((e) => e.url === route.url)?.title;
      const title = route.title || known || wereadFallbackTitle(route.url);
      state.recordWereadBook({ url: route.url, title });
      state.setStudyWereadBook({ url: route.url, title });
      setActiveWeread({ url: route.url, title });
    });

    subscribe<{ key?: unknown }>("study-preview-key", (payload) => {
      const key = typeof payload?.key === "string" ? payload.key : null;
      if (!key) return;
      // A key forwarded from the page is the user acting in the reading
      // region: claim it so region-scoped commands resolve the page instead
      // of whichever main-window column was last touched.
      setActiveKeyRegion("reading");
      const target = resolveBoundCommand(key, "reading");
      // The web zoom only changes a page attribute on the Rust side and
      // needs no focus in the main window. Stealing the focus would leave
      // the user unable to scroll after pressing ⌘= and unable to type into
      // an input field of the page, so such commands run in place.
      if (!needsMainWebviewFocus(target)) {
        if (target) runBoundKey(key, "reading");
        return;
      }
      // The key comes from the native child webview: first pull the keyboard
      // back into the main window webview (`Webview.setFocus` ->
      // makeFirstResponder on the main WKWebView), then run it in the reading
      // region; the target command hands the focus to the input field or the
      // editor itself.
      void getCurrentWebview()
        .setFocus()
        .then(() => runBoundKey(key, "reading"))
        .catch((e) => {
          // Focus in the main window's DOM cannot take the first responder
          // away from the native page, so a rejected hand-off leaves the key
          // looking dead. It is rejected when the capability does not grant
          // `core:webview:allow-set-webview-focus` — a build-time omission
          // that must not disappear into a silent fallback again.
          console.warn("[bnote] could not pull the keyboard back from the page", e);
          runBoundKey(key, "reading");
        });
    });

    return () => {
      cancelled = true;
      for (const off of offs) off();
    };
  }, [setActiveWeread]);

  // Opening a web page: with the translation on the default is plain reading
  // (otherwise the selection is eaten by the annotations and the
  // translation is never usable); with the translation off the previous
  // default stays, which is the highlight annotation directly. Switching
  // the tool is still up to the main window.
  useEffect(() => {
    if (content?.kind === "url") {
      const initial = useAppStore.getState().settings.studyTranslate.enabled ? null : "highlight";
      webToolRef.current = initial;
      setWebTool(initial);
      void agentApi.setStudyPreviewAnnotationMode(initial).catch(() => {});
      return;
    }
    webToolRef.current = null;
    setWebTool(null);
  }, [content]);

  // When the translation switch changes, the flag is pushed to the in-page
  // runtime; when it is turned on the current annotation tool is left, so
  // the translation is immediately usable. When it is turned off the current
  // tool is kept and not forced back to the highlight.
  useEffect(() => {
    if (!previewUrl) return;
    void agentApi.setStudyPreviewTranslate(translateEnabled).catch(() => {});
    if (translateEnabled && webToolRef.current !== null) {
      webToolRef.current = null;
      setWebTool(null);
      void agentApi.setStudyPreviewAnnotationMode(null).catch(() => {});
    }
  }, [previewUrl, translateEnabled]);

  // Before leaving the page the debounced write of the annotation file is flushed (the page still has localStorage as a fallback).
  useEffect(() => {
    const flush = () => flushWebAnnotations();
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flushWebAnnotations();
    };
  }, []);

  return { webTool, toggleWebTool };
}
