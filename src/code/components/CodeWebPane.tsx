import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getKeymapRevision, subscribeKeymap } from "@/commands/keybindingOverrides";
import { runCommand } from "@/commands/registry";
import { useCodeStore } from "../store";
import { parseWebAddress, webTabTitle } from "../webTabs";
import { webForwardBindings, webKeysScript } from "../webKeys";
import { useCodeWebView } from "./useCodeWebView";

/**
 * The web pane: the content column's other occupant (code ↔ web, one at a
 * time), a browser over `file://` HTML and http(s) — a dev server included.
 *
 * The chrome (tab strip, address bar) is DOM in the main window; the page
 * itself is a native child webview per tab, positioned over the stage element
 * (`useCodeWebView`). The stage is the placeholder: nothing inside it is
 * visible while a page is shown, because the native view paints above it.
 *
 * The pane is rendered whenever code mode is (the browser keeps its tabs
 * while the code pane is shown); `active` only decides which of the two the
 * content column shows.
 */
export function CodeWebPane({ active }: { active: boolean }) {
  const tabs = useCodeStore((s) => s.webTabs);
  const activeId = useCodeStore((s) => s.activeWebTabId);
  const root = useCodeStore((s) => s.project?.root ?? null);
  const addressFocus = useCodeStore((s) => s.webAddressFocus);
  const activateWebTab = useCodeStore((s) => s.activateWebTab);
  const closeWebTab = useCodeStore((s) => s.closeWebTab);
  const newWebTab = useCodeStore((s) => s.newWebTab);
  const setWebTabUrl = useCodeStore((s) => s.setWebTabUrl);
  const openWebTab = useCodeStore((s) => s.openWebTab);
  // A rebinding must reach the page without closing it: the keymap revision
  // is the render trigger, the script is rebuilt from the live bindings on
  // each render (a handful of strings).
  useSyncExternalStore(subscribeKeymap, getKeymapRevision, getKeymapRevision);
  const initScript = webKeysScript(webForwardBindings());
  const tab = tabs.find((candidate) => candidate.id === activeId) ?? null;
  const { native, stageRef, error, back, forward, reload } = useCodeWebView({
    active,
    tab,
    initScript,
    root,
  });
  const [draft, setDraft] = useState("");
  const addressRef = useRef<HTMLInputElement | null>(null);

  // The address bar follows the tab (a click inside the page navigates it).
  useEffect(() => {
    setDraft(tab?.url ?? "");
  }, [tab?.id, tab?.url]);

  // ⌘L / the + button: the request counter is the one-shot signal.
  useEffect(() => {
    if (addressFocus === 0) return;
    addressRef.current?.focus();
  }, [addressFocus]);

  const submit = () => {
    const parsed = parseWebAddress(draft, root);
    if (!parsed) return;
    if (!tab) {
      openWebTab(parsed.url);
      return;
    }
    if (parsed.url === tab.url) {
      reload();
      return;
    }
    setWebTabUrl(tab.id, parsed.url);
  };

  return (
    // The browser is its own key region: its chrome is DOM and the page is a
    // native view, so the same commands answer in both places (the in-page
    // runtime forwards the chords). Without the attribute, ⌘T / ⌘W / ⌘1-8
    // pressed in the address bar would resolve against no region.
    <div className="code-web-pane" data-key-region="browser" hidden={!active}>
      <div className="code-web-tabs" role="tablist" aria-label="网页标签">
        {tabs.map((current) => (
          <div
            key={current.id}
            className={`code-web-tab${current.id === activeId ? " is-active" : ""}`}
            role="tab"
            aria-selected={current.id === activeId}
          >
            <button
              type="button"
              className="code-web-tab-main"
              title={current.url || "新标签页"}
              onClick={() => activateWebTab(current.id)}
            >
              {webTabTitle(current)}
            </button>
            <button
              type="button"
              className="code-web-tab-close"
              title="关闭标签页 (⌘W)"
              onClick={() => closeWebTab(current.id)}
            >
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="code-web-tab-new"
          title="新建标签页 (⌘T)"
          onClick={newWebTab}
        >
          +
        </button>
      </div>
      <div className="code-web-toolbar" data-tauri-drag-region="deep">
        <button
          type="button"
          className="code-web-btn"
          title="回到代码区 (⌘⌥/)"
          onClick={() => runCommand("code.toggle-web-pane")}
        >
          {"<>"}
        </button>
        <button type="button" className="code-web-btn" title="后退" onClick={back}>
          ‹
        </button>
        <button type="button" className="code-web-btn" title="前进" onClick={forward}>
          ›
        </button>
        <button
          type="button"
          className="code-web-btn"
          title="刷新"
          onClick={reload}
          disabled={!tab?.url}
        >
          ⟳
        </button>
        <input
          ref={addressRef}
          className="code-web-address"
          placeholder={
            root ? "输入地址,或项目里的 HTML 路径(如 reports/x.html)" : "输入 URL 或本地 HTML 路径"
          }
          value={draft}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            } else if (event.key === "Escape") {
              event.currentTarget.blur();
            }
          }}
        />
        <button
          type="button"
          className="code-web-btn"
          title="在系统浏览器中打开"
          disabled={!tab?.url}
          onClick={() => {
            if (tab?.url) void openUrl(tab.url).catch(() => {});
          }}
        >
          ↗
        </button>
      </div>
      <div className="code-web-stage" ref={stageRef}>
        {!native ? (
          <div className="code-web-empty">网页预览需要应用窗口,浏览器调试模式不可用。</div>
        ) : error ? (
          <div className="code-web-empty code-web-error" role="alert">
            {error}
          </div>
        ) : !tab || !tab.url ? (
          <div className="code-web-empty">
            <span>在地址栏输入 URL,或项目里的 HTML 路径。</span>
            <span className="code-web-hint">
              本地前端项目:先在终端跑起 dev server(如 pnpm dev),再输入 http://localhost:端口。
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
