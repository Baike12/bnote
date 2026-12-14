import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { resolveBoundCommand, runBoundKey } from "@/commands/globalKeys";
import { previewBounds } from "@/study/previewScript";
import { useAppStore } from "@/state/appStore";
import { useCodeStore } from "../store";
import { codeApi } from "../api";
import { subscribeTreeChanges } from "../events";
import { fileTabTouched, webTabIdFromLabel, webTabLabel, type WebTab } from "../webTabs";

/**
 * The native half of the web pane: one child webview per live tab, glued to
 * the rectangle of the stage element (a native view takes no part in DOM
 * layout, exactly like the study preview). This hook owns the show / bounds /
 * visibility calls, the page's events (title, in-page navigation, forwarded
 * keys) and the live reload of a local HTML tab.
 *
 * The webviews outlive this hook: leaving code mode hides them rather than
 * closing them (the browser keeps its pages), and only a project switch or a
 * closed tab frees one (see the store).
 */
/** Browser mode has no native views: the pane shows the address bar but no page. */
export function hasNativeWebviews(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function useCodeWebView(args: {
  active: boolean;
  tab: WebTab | null;
  /** The initialization script (in-page key forwarding); re-evaluated on show. */
  initScript: string;
  root: string | null;
}) {
  const native = hasNativeWebviews();
  const { active, tab, initScript, root } = args;
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** The label+URL that last took the keyboard on show (one handoff per showing). */
  const handoffRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Browser mode mocks `__TAURI_INTERNALS__`, so `native` is true in a plain
  // tab; the bridge's own refusal is the one honest signal that a native view
  // cannot exist here. Once seen, the pane stops calling the native surface
  // and says so instead of showing the bridge's error text.
  const [browserMode, setBrowserMode] = useState(false);
  const canShowNative = native && !browserMode;
  const modal = useAppStore((s) => s.modal);
  const tabs = useCodeStore((s) => s.webTabs);
  const tabsRef = useRef<WebTab[]>(tabs);
  tabsRef.current = tabs;

  // Show the active tab and keep its native view on the stage's rectangle.
  // A ResizeObserver covers size changes (divider drags, the notes fold, a
  // window resize); a move without a resize (the projects divider, the
  // sidebar toggle) is reported by the layout's bnote:study-layout-resize
  // event and by the force flag below.
  useEffect(() => {
    if (!canShowNative || !active || !tab?.url) return;
    const stage = stageRef.current;
    if (!stage) return;
    const label = webTabLabel(tab.id);
    let stale = false;
    setError(null);
    void codeApi
      .webPreviewShow(label, tab.url, previewBounds(stage), initScript)
      .then(() => {
        if (stale) return;
        // The page is where the keyboard belongs once the browser is the
        // content: a link click or ⌘⌥/ ends with the page receiving keys
        // (its chords are forwarded back in the browser region). One handoff
        // per showing — a rebinding re-runs the effect but must not pull the
        // keyboard away from the address bar.
        const shown = `${label}\n${tab.url}`;
        if (handoffRef.current === shown) return;
        handoffRef.current = shown;
        void codeApi.webPreviewFocus(label).catch(() => {});
      })
      .catch((e: unknown) => {
        if (stale) return;
        const raw = String(e);
        if (raw.includes("BROWSER_MODE")) {
          setBrowserMode(true);
          return;
        }
        setError(raw.replace(/^(Error:\s*)?[A-Z_]+:\s*/, ""));
        // A failed navigation must not leave the previous page painted over
        // the error: the view, if it exists, is hidden until the next URL.
        void codeApi.webPreviewSetVisible(label, false).catch(() => {});
      });
    const sync = () => {
      const el = stageRef.current;
      if (!el) return;
      void codeApi.webPreviewSetBounds(webTabLabel(tab.id), previewBounds(el)).catch(() => {});
    };
    const observer = new ResizeObserver(sync);
    observer.observe(stage);
    window.addEventListener("bnote:study-layout-resize", sync);
    return () => {
      stale = true;
      // Re-showing the pane (the effect re-runs on activation) hands the
      // keyboard to the page again.
      handoffRef.current = null;
      observer.disconnect();
      window.removeEventListener("bnote:study-layout-resize", sync);
    };
  }, [canShowNative, active, tab?.id, tab?.url, initScript]);

  // Visibility: the native view paints above the DOM, so it is shown only
  // when the browser is the content and no HTML overlay is open. Every other
  // live tab is hidden (not closed): a tab switch is a show/hide, and the
  // hidden pages keep their state.
  useEffect(() => {
    if (!canShowNative) return;
    const visibleLabel = active && modal === null && tab?.url ? webTabLabel(tab.id) : null;
    for (const current of tabsRef.current) {
      if (!current.url) continue;
      const label = webTabLabel(current.id);
      void codeApi.webPreviewSetVisible(label, label === visibleLabel).catch(() => {});
    }
  }, [canShowNative, active, modal, tab?.id, tab?.url]);

  // Leaving code mode parks the views: hidden, never closed, so the pages
  // are still there when the mode comes back.
  useEffect(() => {
    return () => {
      if (!canShowNative) return;
      for (const current of tabsRef.current) {
        if (!current.url) continue;
        void codeApi.webPreviewSetVisible(webTabLabel(current.id), false).catch(() => {});
      }
    };
  }, [canShowNative]);

  // The page's reports: its title (tab strip), the URL after an in-page
  // navigation (address bar), and the chords pressed inside the page.
  useEffect(() => {
    if (!canShowNative) return;
    const offs: Array<() => void> = [];
    let disposed = false;
    const add = (name: string, handler: (payload: unknown) => void) => {
      void listen(name, (event) => handler(event.payload)).then(
        (off) => {
          if (disposed) off();
          else offs.push(off);
        },
        () => {
          // Outside Tauri (browser harness): no event source.
        },
      );
    };

    add("code-preview-loaded", (payload) => {
      const data = payload as { label?: unknown; url?: unknown } | null;
      if (!data || typeof data.label !== "string" || typeof data.url !== "string") return;
      const id = webTabIdFromLabel(data.label);
      if (id === null) return;
      useCodeStore.getState().setWebTabUrl(id, data.url);
    });
    add("code-preview-title", (payload) => {
      const data = payload as { label?: unknown; title?: unknown } | null;
      if (!data || typeof data.label !== "string" || typeof data.title !== "string") return;
      const id = webTabIdFromLabel(data.label);
      if (id === null) return;
      useCodeStore.getState().setWebTabTitle(id, data.title);
    });
    add("code-preview-key", (payload) => {
      const data = payload as { label?: unknown; key?: unknown } | null;
      if (!data || typeof data.label !== "string" || typeof data.key !== "string") return;
      const id = webTabIdFromLabel(data.label);
      if (id === null) return;
      runForwardedKey(data.key);
    });

    return () => {
      disposed = true;
      for (const off of offs) off();
    };
  }, [canShowNative]);

  // Live reload of a local HTML tab: the project watcher already reports the
  // files an agent (or a shell) wrote; a page showing one of them reloads.
  // Dev-server pages are not reloaded here — Vite's HMR client in the page
  // does it better (it keeps the app's state).
  useEffect(() => {
    if (!canShowNative) return;
    return subscribeTreeChanges((change) => {
      const store = useCodeStore.getState();
      const current = store.webTabs.find((candidate) => candidate.id === store.activeWebTabId);
      if (!current || !current.url) return;
      if (!fileTabTouched(current.url, root, change)) return;
      void codeApi.webPreviewAction(webTabLabel(current.id), "reload").catch(() => {});
    });
  }, [canShowNative, root]);

  return {
    native: canShowNative,
    stageRef,
    error,
    back: () => tab && void codeApi.webPreviewAction(webTabLabel(tab.id), "back").catch(() => {}),
    forward: () =>
      tab && void codeApi.webPreviewAction(webTabLabel(tab.id), "forward").catch(() => {}),
    reload: () =>
      tab && void codeApi.webPreviewAction(webTabLabel(tab.id), "reload").catch(() => {}),
  };
}

/**
 * A chord forwarded from the page. The commands that need a DOM element
 * (the address bar, a new tab) pull the keyboard back into the main window
 * first; a tab switch hands it to the newly shown native view, and closing
 * the browser hands it back to the main window.
 */
function runForwardedKey(key: string): void {
  const target = resolveBoundCommand(key, "browser");
  if (!target) return;
  const pullsFocus =
    target.id === "code.focus-web-address" ||
    target.id === "code.new-web-tab" ||
    target.id === "code.toggle-web-pane";
  const handOver = () => {
    if (pullsFocus) {
      runBoundKey(key, "browser");
      return;
    }
    runBoundKey(key, "browser");
    requestAnimationFrame(() => {
      const store = useCodeStore.getState();
      if (store.webPane && store.activeWebTabId !== null) {
        void codeApi
          .webPreviewFocus(webTabLabel(store.activeWebTabId))
          .catch((e) => console.warn("[code] focusing the web preview failed", e));
      } else {
        void getCurrentWebview()
          .setFocus()
          .catch(() => {});
      }
    });
  };
  if (pullsFocus) {
    // The page is a separate first responder; a DOM input cannot take the
    // keyboard until the main window has it back.
    void getCurrentWebview()
      .setFocus()
      .then(handOver)
      .catch(() => handOver());
    return;
  }
  handOver();
}
