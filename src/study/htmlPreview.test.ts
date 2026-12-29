import { describe, expect, it } from "vitest";

import { PREVIEW_HEIGHT_FLAG, wrapPreviewDocument } from "./htmlPreview";

/**
 * The preview document is built by string surgery and shipped into a sandboxed
 * iframe; its contract with the height channel is locked here: the user code
 * stays verbatim (byte for byte), the token is embedded as a JSON string
 * literal, and the reporter only ever fires after the DOM exists.
 */
describe("wrapPreviewDocument", () => {
  it("keeps the user code verbatim and appends the height reporter", () => {
    const code = "<p>你好</p>\n<script>document.body.style.color='red'</script>";
    const doc = wrapPreviewDocument(code, "t1", []);
    expect(doc.startsWith(`${code}\n`)).toBe(true);
    expect(doc).toContain("parent.postMessage");
    expect(doc).toContain(JSON.stringify(PREVIEW_HEIGHT_FLAG));
    expect(doc).toContain(JSON.stringify("t1"));
  });

  it("embeds the forwarded keys and updates them over the channel", () => {
    const doc = wrapPreviewDocument("<p>x</p>", "t1", ["Mod-Alt-a", "Mod-p"]);
    // The frame matches against the pushed list with the command layer's own
    // parser and key normalization, and reports a hit to the parent.
    expect(doc).toContain(JSON.stringify(["Mod-Alt-a", "Mod-p"]));
    expect(doc).toContain("function parseBinding");
    expect(doc).toContain("function eventKeyName");
    expect(doc).toContain("key:hit");
    expect(doc).toContain("d.keys");
    // A preview that the user clicks claims its key region too.
    expect(doc).toContain("focus:true");
  });

  it("the token is embedded as a JSON literal (quotes and backslashes cannot break out)", () => {
    const token = 'x";}</script><script>alert(1)</script>';
    const doc = wrapPreviewDocument("<p>x</p>", token, []);
    // The raw token never appears unescaped: JSON.stringify quotes it, and `<`
    // is \u-escaped so it cannot close the inline script element either.
    expect(doc).toContain(JSON.stringify(token).replace(/</g, "\\u003c"));
    expect(doc.indexOf(token)).toBe(-1);
    // The reporter itself carries no markup: the document ends with the
    // element's own closing tag, and nothing inside the script closes early.
    expect(doc.endsWith("</script>")).toBe(true);
    expect(doc.slice(0, -1).lastIndexOf("<script>")).toBeLessThan(doc.lastIndexOf("</script>"));
  });

  it("reports the pointer's shape from the framed document as well", () => {
    const doc = wrapPreviewDocument("<p>x</p>", "t1", []);
    // The framed document owns the cursor while the pointer is inside it: it
    // reports the facts at the pointer and the app resolves them with the one
    // resolver (its collector is embedded as source text).
    expect(doc).toContain("cursorFacts");
    expect(doc).toContain("caretRangeFromPoint");
    expect(doc).toContain("pointermove");
    // The embedded collector carries no markup that could close the script,
    // and the whole reporter still parses as JavaScript.
    expect(doc.endsWith("</script>")).toBe(true);
    const open = doc.slice(0, -1).lastIndexOf("<script>");
    expect(open).toBeLessThan(doc.lastIndexOf("</script>"));
    const script = doc.slice(open + "<script>".length, doc.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
  });

  it("carries the highlight runtime of the preview frame", () => {
    const doc = wrapPreviewDocument("<p>带权最小二乘</p>", "t1", []);
    // The highlight runtime runs inside the frame (the panel cannot reach its
    // DOM), with its own mark host, the anchor relocation helpers and the
    // heavier I-beam as an inlined data URL.
    expect(doc).toContain("function previewHighlightRuntime");
    expect(doc).toContain("bnote-preview-hl-host");
    expect(doc).toContain("agent-hl-mark");
    expect(doc).toContain("function locateQuote");
    expect(doc).toContain("function textPointAt");
    expect(doc).toContain("function mergeLineRects");
    expect(doc).toContain("data:image/png;base64");
    // Still one inline script, parseable as JavaScript.
    const open = doc.slice(0, -1).lastIndexOf("<script>");
    expect(open).toBeLessThan(doc.lastIndexOf("</script>"));
    const script = doc.slice(open + "<script>".length, doc.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
  });

  it("measures the body's content-sized box, never the viewport it is given", () => {
    const doc = wrapPreviewDocument("<p>x</p>", "t", []);
    // `documentElement.scrollHeight` is floored by the iframe viewport, and the
    // frame's height is this report — reading it would let the height only
    // grow (a narrower measurement locking in a blank band after a reflow).
    // It survives only as the no-body fallback.
    expect(doc).toContain("getBoundingClientRect");
    expect(doc.match(/documentElement\.scrollHeight/g)).toHaveLength(1);
    expect(doc).toContain("ResizeObserver(send).observe(document.body)");
  });
});

/**
 * Executes the appended script against a minimal DOM stub: the framed
 * document's key routing is a separate event tree and must be proven, not just
 * string-matched.
 */
function runPreview(keys: string[], token = "t1") {
  const doc = wrapPreviewDocument("<p>x</p>", token, keys);
  const script = doc.slice(
    doc.indexOf("<script>") + "<script>".length,
    doc.lastIndexOf("</script>"),
  );
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const posted: Array<Record<string, unknown>> = [];
  const parent = { postMessage: (data: Record<string, unknown>) => posted.push(data) };
  const windowStub = {
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  const documentStub = {
    readyState: "loading",
    addEventListener() {},
    body: null,
    documentElement: { scrollHeight: 0 },
  };
  const navigatorStub = { platform: "MacIntel", userAgent: "" };
  const run = new Function("window", "document", "parent", "navigator", "setTimeout", script);
  run(windowStub, documentStub, parent, navigatorStub, () => 0);
  const dispatch = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return { parent, posted, dispatch };
}

function keyEvent(init: {
  key: string;
  code: string;
  metaKey?: boolean;
  altKey?: boolean;
  target?: unknown;
}) {
  let prevented = false;
  let stopped = false;
  const event = {
    key: init.key,
    code: init.code,
    metaKey: init.metaKey ?? false,
    ctrlKey: false,
    altKey: init.altKey ?? false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    target: init.target ?? null,
    preventDefault() {
      prevented = true;
      event.defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  };
  return { event, prevented: () => prevented, stopped: () => stopped };
}

describe("preview key forwarding", () => {
  it("reports a matched chord and stops the framed page from also handling it", () => {
    const env = runPreview(["Mod-Alt-a"]);
    const key = keyEvent({ key: "å", code: "KeyA", metaKey: true, altKey: true });
    env.dispatch("keydown", key.event);
    expect(env.posted).toContainEqual({ __bnotePreview: "t1", key: "Mod-Alt-a" });
    expect(key.prevented()).toBe(true);
    expect(key.stopped()).toBe(true);
  });

  it("leaves every unbound key to the framed page", () => {
    const env = runPreview(["Mod-Alt-a"]);
    const key = keyEvent({ key: "b", code: "KeyB", metaKey: true });
    env.dispatch("keydown", key.event);
    expect(env.posted).toEqual([]);
    expect(key.prevented()).toBe(false);
  });

  it("leaves plain navigation keys to a text control inside the frame", () => {
    const env = runPreview(["PageDown"]);
    const input = { nodeType: 1, tagName: "INPUT", isContentEditable: false };
    const key = keyEvent({ key: "PageDown", code: "PageDown", target: input });
    env.dispatch("keydown", key.event);
    expect(env.posted).toEqual([]);
    expect(key.prevented()).toBe(false);
  });

  it("adopts the key list the main window pushes after a rebinding", () => {
    const env = runPreview(["Mod-Alt-a"]);
    env.dispatch("message", {
      source: env.parent,
      data: { __bnotePreview: "t1", keys: ["Mod-b"] },
    });
    const key = keyEvent({ key: "b", code: "KeyB", metaKey: true });
    env.dispatch("keydown", key.event);
    expect(env.posted).toContainEqual({ __bnotePreview: "t1", key: "Mod-b" });
  });
});
