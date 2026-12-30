import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerCommands } from "@/commands/registry";
import { keyRegionOwner, setActiveKeyRegion } from "@/commands/globalKeys";
import { applyOverrides } from "@/commands/keys";
import { codeFingerprint, type AgentHighlight } from "@/agent/highlights";
import { AgentHighlightContext, type AgentHighlightApi } from "./AgentHighlights";
import { HtmlPreview } from "./HtmlPreview";
import { clearPreviewHeights, knownPreviewHeight, rememberPreviewHeight } from "./htmlPreviewCache";

/**
 * An agent HTML preview inside the virtualized transcript.
 *
 * The 2026-12-08 report — HTML blocks make the panel stutter and show a large
 * blank band — came from two properties this test locks down: the frame must
 * paint at its last measured height on a remount (the virtualizer's spacers
 * already hold it; a short first frame shrinks the scroller's range and clamps
 * the reader), and a height report must update both the frame and the cache.
 * Measured in the harness, the old remount dipped the scroller's height by
 * 461px for ~40ms.
 */

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let blobs: Blob[] = [];
const ran: string[] = [];

beforeEach(() => {
  clearPreviewHeights();
  blobs = [];
  ran.length = 0;
  applyOverrides({});
  setActiveKeyRegion("notes");
  registerCommands([
    {
      id: "region.focus-notes",
      title: "test focus notes",
      category: "test",
      run: () => {
        ran.push("region.focus-notes");
      },
    },
  ]);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: (blob: Blob) => {
      blobs.push(blob);
      return `blob:preview-${blobs.length}`;
    },
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host = null;
});

async function mount(code: string, api?: AgentHighlightApi): Promise<HTMLDivElement> {
  host = document.createElement("div");
  // The preview always lives inside the Agent panel's key region.
  host.setAttribute("data-key-region", "agent");
  document.body.append(host);
  root = createRoot(host);
  const preview = createElement(HtmlPreview, { code });
  await act(async () => {
    root?.render(
      api ? createElement(AgentHighlightContext.Provider, { value: api }, preview) : preview,
    );
  });
  return host;
}

function highlightApi(
  over: Partial<AgentHighlightApi> & { annotations?: readonly AgentHighlight[] } = {},
): AgentHighlightApi {
  return {
    tool: false,
    annotations: [],
    addMd: () => {},
    remove: () => {},
    setHtml: () => {},
    ...over,
  };
}

/** The height token the frame was built with (the script's `t` literal). */
async function tokenOfLatestDocument(): Promise<string> {
  const blob = blobs[blobs.length - 1];
  if (!blob) throw new Error("no preview document was uploaded");
  const document_ = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
  const match = document_.match(/var f="__bnotePreview",t="([^"]+)"/);
  if (!match) throw new Error("the height token is missing from the document");
  return match[1];
}

describe("HtmlPreview", () => {
  it("paints a remounted preview at its remembered height", async () => {
    const code = "<p>remembered</p>";
    rememberPreviewHeight(code, 612);
    const el = await mount(code);
    const frame = el.querySelector<HTMLIFrameElement>("iframe.agent-html-frame");
    expect(frame?.style.height).toBe("612px");
  });

  it("leaves the frame at its default box until the first report arrives", async () => {
    const el = await mount("<p>first time</p>");
    const frame = el.querySelector<HTMLIFrameElement>("iframe.agent-html-frame");
    expect(frame).not.toBeNull();
    // No remembered height yet: the frame keeps the CSS box until it reports.
    expect(frame?.style.height).toBe("");
  });

  it("applies a reported height to the frame and remembers it for the next mount", async () => {
    const code = "<p>measured</p>";
    const el = await mount(code);
    const token = await tokenOfLatestDocument();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { __bnotePreview: token, height: 640.4 } }),
      );
    });
    const frame = el.querySelector<HTMLIFrameElement>("iframe.agent-html-frame");
    expect(frame?.style.height).toBe("640px");
    expect(knownPreviewHeight(code)).toBe(640);
  });

  it("ignores a report from a frame it is not showing", async () => {
    const code = "<p>current</p>";
    const el = await mount(code);
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { __bnotePreview: "stale-input", height: 900 } }),
      );
    });
    const frame = el.querySelector<HTMLIFrameElement>("iframe.agent-html-frame");
    expect(frame?.style.height).toBe("");
    expect(knownPreviewHeight(code)).toBeNull();
  });

  it("runs a chord forwarded from the frame in the agent region", async () => {
    await mount("<p>interactive</p>");
    const token = await tokenOfLatestDocument();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { __bnotePreview: token, key: "Mod-Alt-n" } }),
      );
    });
    expect(ran).toEqual(["region.focus-notes"]);
    expect(keyRegionOwner()).toBe("agent");
  });

  it("ignores a forwarded chord whose frame is no longer shown", async () => {
    await mount("<p>interactive</p>");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { __bnotePreview: "stale", key: "Mod-Alt-n" } }),
      );
    });
    expect(ran).toEqual([]);
  });

  it("pushes the document's highlights and the tool mode into the frame", async () => {
    const code = "<p>highlight me</p>";
    const sent: Record<string, unknown>[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLIFrameElement.prototype,
      "contentWindow",
    );
    Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
      configurable: true,
      get: () => ({ postMessage: (data: Record<string, unknown>) => sent.push(data) }),
    });
    try {
      const annotations: AgentHighlight[] = [
        {
          id: "h1",
          target: { kind: "html", code: codeFingerprint(code) },
          quote: "highlight",
          prefix: "",
          suffix: "",
          offset: 0,
          createdAt: 1,
        },
        {
          id: "other",
          target: { kind: "html", code: codeFingerprint("<p>another document</p>") },
          quote: "highlight",
          prefix: "",
          suffix: "",
          offset: 0,
          createdAt: 1,
        },
      ];
      await mount(code, highlightApi({ tool: true, annotations }));
      const last = sent[sent.length - 1];
      expect(last?.mode).toBe("highlight");
      expect(last?.highlights).toEqual([expect.objectContaining({ id: "h1", quote: "highlight" })]);
    } finally {
      if (descriptor)
        Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", descriptor);
    }
  });

  it("hands a frame's highlight list to the panel store", async () => {
    const code = "<p>highlight me</p>";
    const calls: { code: string; list: AgentHighlight[] }[] = [];
    await mount(
      code,
      highlightApi({
        setHtml: (doc, list) => {
          calls.push({ code: doc, list });
        },
      }),
    );
    const token = await tokenOfLatestDocument();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            __bnotePreview: token,
            highlights: [{ id: "h1", quote: "highlight", prefix: "", suffix: "", offset: 0 }],
          },
        }),
      );
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.code).toBe(codeFingerprint(code));
    expect(calls[0]?.list[0]).toEqual(
      expect.objectContaining({
        id: "h1",
        quote: "highlight",
        target: { kind: "html", code: codeFingerprint(code) },
      }),
    );
  });

  it("claims the agent region when the user acts inside the frame", async () => {
    await mount("<p>interactive</p>");
    const token = await tokenOfLatestDocument();
    expect(keyRegionOwner()).toBe("notes");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { __bnotePreview: token, focus: true } }),
      );
    });
    expect(keyRegionOwner()).toBe("agent");
  });

  it("reuses the uploaded document on a remount and still accepts its height reports", async () => {
    const code = "<p>remounted</p>";
    const first = await mount(code);
    const token = await tokenOfLatestDocument();
    expect(first.querySelector("iframe.agent-html-frame")).not.toBeNull();
    expect(blobs).toHaveLength(1);

    await act(async () => root?.unmount());
    root = null;
    const second = await mount(code);

    // No second upload: the iframe is there on the first render with the same document.
    expect(blobs).toHaveLength(1);
    const frame = second.querySelector<HTMLIFrameElement>("iframe.agent-html-frame");
    expect(frame?.getAttribute("src")).toBe("blob:preview-1");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { __bnotePreview: token, height: 321 } }),
      );
    });
    expect(second.querySelector<HTMLIFrameElement>("iframe.agent-html-frame")?.style.height).toBe(
      "321px",
    );
  });
});
