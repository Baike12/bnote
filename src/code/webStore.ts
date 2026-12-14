/**
 * The web pane's tab transitions, as one concern.
 *
 * Split from the main store for the same reason as `treeStore`: the tab list,
 * the active tab and the code ↔ web switch are one model with one writer, and
 * the rules about closing (which neighbor takes over, when the browser
 * closes) are pure list work already locked by `webTabs.test.ts`. The native
 * views follow these transitions in `useCodeWebView`; the store only says
 * which tabs exist and which one is on screen.
 */
import { useAppStore } from "@/state/appStore";
import { codeApi } from "./api";
import type { CodeState } from "./storeTypes";
import {
  addWebTab,
  closeWebTabState,
  MAX_WEB_TABS,
  nextWebTabId,
  setWebTabTitle as withWebTabTitle,
  setWebTabUrl as withWebTabUrl,
  webTabLabel,
} from "./webTabs";

type Get = () => CodeState;
type Set = (partial: Partial<CodeState> | ((state: CodeState) => Partial<CodeState>)) => void;

/** The web pane's empty state: opening/closing a project starts from here. */
export function webPaneReset(): Pick<
  CodeState,
  "webPane" | "webTabs" | "activeWebTabId" | "webAddressFocus"
> {
  return { webPane: false, webTabs: [], activeWebTabId: null, webAddressFocus: 0 };
}

export type WebPaneActions = Pick<
  CodeState,
  | "openWebPane"
  | "showCodePane"
  | "toggleWebPane"
  | "newWebTab"
  | "openWebTab"
  | "closeWebTab"
  | "activateWebTab"
  | "setWebTabUrl"
  | "setWebTabTitle"
  | "requestWebAddressFocus"
>;

export function createWebActions(set: Set, get: Get): WebPaneActions {
  return {
    openWebPane(url) {
      if (url) {
        get().openWebTab(url);
        return;
      }
      const { webTabs, activeWebTabId } = get();
      if (webTabs.length === 0) {
        // A fresh tab is a blank page: the address bar takes the keyboard,
        // the webview is only created once a URL is submitted.
        get().newWebTab();
        return;
      }
      const active = activeWebTabId ?? webTabs[webTabs.length - 1].id;
      set({ webPane: true, activeWebTabId: active });
      // A blank tab has no page to focus: the address bar is the one place
      // the browser can send the keyboard to.
      if (!webTabs.find((tab) => tab.id === active)?.url) get().requestWebAddressFocus();
    },

    showCodePane() {
      set({ webPane: false });
    },

    toggleWebPane() {
      if (get().webPane) get().showCodePane();
      else get().openWebPane();
    },

    newWebTab() {
      const { webTabs } = get();
      if (webTabs.length >= MAX_WEB_TABS) {
        useAppStore.getState().showToast(`最多同时打开 ${MAX_WEB_TABS} 个网页标签`);
        return;
      }
      const id = nextWebTabId(webTabs);
      set({
        webTabs: addWebTab(webTabs, { id, url: "", title: "" }),
        activeWebTabId: id,
        webPane: true,
        webAddressFocus: get().webAddressFocus + 1,
      });
    },

    openWebTab(url) {
      const { webTabs } = get();
      const existing = webTabs.find((tab) => tab.url === url);
      if (existing) {
        set({ activeWebTabId: existing.id, webPane: true });
        return existing.id;
      }
      if (webTabs.length >= MAX_WEB_TABS) {
        useAppStore.getState().showToast(`最多同时打开 ${MAX_WEB_TABS} 个网页标签`);
        return null;
      }
      const id = nextWebTabId(webTabs);
      set({
        webTabs: addWebTab(webTabs, { id, url, title: "" }),
        activeWebTabId: id,
        webPane: true,
      });
      return id;
    },

    closeWebTab(id) {
      const { webTabs, activeWebTabId } = get();
      const next = closeWebTabState(webTabs, activeWebTabId, id);
      if (next.tabs === webTabs) return;
      set({
        webTabs: next.tabs,
        activeWebTabId: next.activeId,
        // Closing the last tab closes the browser: the code pane is the
        // meaningful thing to show again.
        ...(next.tabs.length === 0 ? { webPane: false } : {}),
      });
      void codeApi
        .webPreviewClose(webTabLabel(id))
        .catch((e) => console.warn("[code] closing the web preview failed", e));
    },

    activateWebTab(id) {
      if (!get().webTabs.some((tab) => tab.id === id)) return;
      set({ activeWebTabId: id, webPane: true });
    },

    setWebTabUrl(id, url) {
      set({ webTabs: withWebTabUrl(get().webTabs, id, url) });
    },

    setWebTabTitle(id, title) {
      set({ webTabs: withWebTabTitle(get().webTabs, id, title) });
    },

    requestWebAddressFocus() {
      set({ webPane: true, webAddressFocus: get().webAddressFocus + 1 });
    },
  };
}
