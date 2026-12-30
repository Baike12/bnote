import { useContext, useEffect, useMemo, useRef, useState } from "react";

import { agentPreviewForwardKeys } from "@/commands/keys";
import { subscribeKeymap } from "@/commands/keybindingOverrides";
import { regionFromTarget, runBoundKey, setActiveKeyRegion } from "@/commands/globalKeys";
import { agentApi } from "@/lib/tauri";
import { PREVIEW_HEIGHT_FLAG, wrapPreviewDocument } from "@/study/htmlPreview";
import { codeFingerprint, htmlHighlights, type AgentHighlight } from "@/agent/highlights";
import { AgentHighlightContext, type AgentHighlightApi } from "./AgentHighlights";
import {
  knownPreviewDocument,
  knownPreviewHeight,
  rememberPreviewDocument,
  rememberPreviewHeight,
} from "./htmlPreviewCache";
import { SCROLL_ROOT, holdViewOverBlock } from "./panelScroll";

type Mode = "preview" | "code";

interface Loaded {
  code: string;
  url: string;
  /** The token the uploaded document reports its height/highlights with. */
  token: string;
}

function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

/** The frame's whole input: the forwarded keys, its highlight anchors and the highlight tool's state. */
interface FrameState {
  keys: string[];
  highlights: AgentHighlight[];
  mode: "highlight" | null;
}

/** Hands the frame its current state (the script matches the keys and draws the highlights). */
function postFrameState(frame: HTMLIFrameElement | null, token: string, state: FrameState): void {
  const target = frame?.contentWindow;
  if (!target) return;
  target.postMessage(
    {
      [PREVIEW_HEIGHT_FLAG]: token,
      keys: state.keys,
      highlights: state.highlights,
      mode: state.mode,
    },
    "*",
  );
}

/**
 * A live preview for one `html` code block of an agent reply.
 *
 * The document goes to the native `agent-preview` protocol (commands/preview.rs)
 * and renders in a sandboxed iframe (`allow-scripts`, no `allow-same-origin`:
 * the page gets an opaque origin and cannot touch the app, the vault or IPC).
 * srcdoc / blob / data frames are not usable in the packaged webview — the app
 * CSP is inherited into every local-scheme document and their inline scripts
 * are blocked (measured offscreen), so the custom scheme is the only channel.
 *
 * The frame reports its content height over postMessage; the per-upload token
 * ties a message to the frame that sent it — every mounted preview hears every
 * message, and only the owner of the token accepts it. Browser mode (no custom
 * scheme, no inherited CSP) falls back to a blob: URL — dev-only.
 *
 * The frame's height is laid out from the first paint: the last measured
 * height is remembered per source (htmlPreviewCache), so a remount inside the
 * virtualized transcript occupies the size its geometry already holds instead
 * of collapsing to a placeholder and growing back. A height that still changes
 * after paint is paid in the scroller, like a rendered diagram — never by
 * pushing the rows the reader is looking at.
 */
export function HtmlPreview({ code }: { code: string }) {
  const [mode, setMode] = useState<Mode>("preview");
  // A source uploaded earlier in this session starts with its document at
  // hand: the iframe mounts on the first render (no loading placeholder, no
  // IPC round-trip on the switch path).
  const [loaded, setLoaded] = useState<Loaded | null>(() => {
    const known = knownPreviewDocument(code);
    return known ? { code, url: known.url, token: known.token } : null;
  });
  const [height, setHeight] = useState<number | null>(() => knownPreviewHeight(code));
  const rootRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The upload is async; a stale answer must not overwrite the URL of newer
  // code (single writer: the effect owns `loaded` and proves freshness by its
  // own sequence number).
  const seq = useRef(0);
  // The document this component is currently showing. A height report belongs
  // to the code that document was built from, which may already be superseded
  // when the report lands.
  const shown = useRef<{ token: string; code: string } | null>(
    loaded ? { token: loaded.token, code: loaded.code } : null,
  );
  // Highlights live in the panel's store, keyed by this document's fingerprint:
  // the frame reloads whenever the source changes or the row remounts, and
  // the stored anchors are pushed into the fresh document.
  const highlightsApi = useContext(AgentHighlightContext);
  const codeId = useMemo(() => codeFingerprint(code), [code]);
  const anchors = useMemo(
    () =>
      highlightsApi.annotations.filter((a) => a.target.kind === "html" && a.target.code === codeId),
    [highlightsApi.annotations, codeId],
  );
  const pushRef = useRef<FrameState>({ keys: [], highlights: [], mode: null });
  pushRef.current = {
    keys: agentPreviewForwardKeys(),
    highlights: anchors,
    mode: highlightsApi.tool ? "highlight" : null,
  };
  // The message listener is subscribed once; it reaches the current store
  // through a ref (the document it reports for is `shown.current.code`).
  const reportRef = useRef<{ code: string; setHtml: AgentHighlightApi["setHtml"] }>({
    code: codeId,
    setHtml: highlightsApi.setHtml,
  });
  reportRef.current = { code: codeId, setHtml: highlightsApi.setHtml };

  // A new source starts from its own remembered height, not the old block's.
  useEffect(() => {
    setHeight(knownPreviewHeight(code));
  }, [code]);

  useEffect(() => {
    if (mode !== "preview") return;
    if (loaded && loaded.code === code) return;
    const known = knownPreviewDocument(code);
    if (known) {
      shown.current = { token: known.token, code };
      setLoaded({ code, url: known.url, token: known.token });
      return;
    }
    const mine = ++seq.current;
    const token = `${mine}-${Date.now().toString(36)}`;
    const document_ = wrapPreviewDocument(code, token, agentPreviewForwardKeys());
    const upload = isTauriRuntime()
      ? agentApi.putPreview(document_)
      : Promise.resolve(URL.createObjectURL(new Blob([document_], { type: "text/html" })));
    upload
      .then((url) => {
        if (seq.current !== mine) return;
        rememberPreviewDocument(code, { url, token });
        shown.current = { token, code };
        setLoaded({ code, url, token });
      })
      .catch(() => {
        // No URL: keep the previous state; the code view is one click away
        // and the failure is not actionable for the user.
      });
  }, [code, mode, loaded]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const record = data as Record<string, unknown>;
      const current = shown.current;
      if (current === null || record[PREVIEW_HEIGHT_FLAG] !== current.token) return;
      if (Array.isArray(record.highlights)) {
        // The frame owns the highlight list of its document (it created or
        // removed one); the panel persists what it reports.
        reportRef.current.setHtml(
          reportRef.current.code,
          htmlHighlights(reportRef.current.code, record.highlights),
        );
        return;
      }
      if (record.focus === true) {
        const region = regionFromTarget(rootRef.current);
        if (region) setActiveKeyRegion(region);
        return;
      }
      if (typeof record.key === "string") {
        // A chord pressed inside the sandboxed frame: run it in the region the
        // preview sits in, the same way the window dispatcher would have.
        const region = regionFromTarget(rootRef.current) ?? "agent";
        setActiveKeyRegion(region);
        runBoundKey(record.key, region);
        return;
      }
      const value = record.height;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return;
      const next = Math.round(value);
      rememberPreviewHeight(current.code, next);
      setHeight(next);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Rebindings follow immediately: the frame only matches the list it was
  // given, so a changed keybindings table has to reach a live preview.
  useEffect(() => {
    if (!loaded) return;
    const push = () => {
      const current = shown.current;
      if (current) postFrameState(frameRef.current, current.token, pushRef.current);
    };
    push();
    return subscribeKeymap(push);
  }, [loaded]);

  // The highlight list and the tool switch reach the live frame the same way:
  // a highlight added in the prose of this message, a removal, or the tool
  // being turned on or off while the preview is on screen.
  useEffect(() => {
    const current = shown.current;
    if (!loaded || !current) return;
    postFrameState(frameRef.current, current.token, pushRef.current);
  }, [loaded, anchors, highlightsApi.tool]);

  // A late height (a first measurement, a reflow after a column resize) moves
  // every row below the block; the enclosing scroll container pays it in
  // scrollTop. The transcript's unit observer deliberately leaves a straddling
  // unit's growth to the block, so this is the only writer for that case.
  useEffect(() => {
    const element = rootRef.current;
    const scroller = element?.closest(SCROLL_ROOT);
    if (!element || !(scroller instanceof HTMLElement)) return;
    return holdViewOverBlock(scroller, element);
  }, []);

  const frameStyle = height !== null ? { height } : undefined;

  return (
    <div className="agent-html-preview" ref={rootRef}>
      <div className="agent-html-preview-bar">
        <div className="agent-html-preview-tabs" role="tablist">
          <button
            className={`agent-html-preview-tab${mode === "preview" ? " is-active" : ""}`}
            onClick={() => setMode("preview")}
          >
            预览
          </button>
          <button
            className={`agent-html-preview-tab${mode === "code" ? " is-active" : ""}`}
            onClick={() => setMode("code")}
          >
            源码
          </button>
        </div>
      </div>
      {mode === "preview" ? (
        loaded ? (
          <iframe
            ref={frameRef}
            className="agent-html-frame"
            src={loaded.url}
            style={frameStyle}
            sandbox="allow-scripts allow-modals allow-forms"
            title="HTML 预览"
            onLoad={() => {
              const current = shown.current;
              if (current) postFrameState(frameRef.current, current.token, pushRef.current);
            }}
          />
        ) : (
          <div className="agent-html-frame agent-html-frame-loading" style={frameStyle}>
            预览生成中…
          </div>
        )
      ) : (
        <pre className="agent-code">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}
