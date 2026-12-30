import { useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeVault } from "@/test/fakeVault";
import { flushAgentHighlights } from "@/agent/highlights";
import { AgentHighlightProvider } from "./AgentHighlights";
import { AssistantText } from "./transcriptCards";

/**
 * The panel side of the agent highlights: the provider owns one session's
 * list, turns a selection in the markdown prose into a stored highlight,
 * removes one on click and persists both to the session's sidecar file.
 * Geometry is stubbed (jsdom has no layout); the marks' real positions are
 * verified in the box scenario.
 */

const QUOTE = "可以被高亮";

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function rectList(...rects: DOMRect[]): DOMRectList {
  const arr = rects as unknown as DOMRectList & DOMRect[];
  Object.defineProperty(arr, "item", { value: (i: number) => rects[i] ?? null });
  return arr;
}

function Fixture({ tool, path }: { tool: boolean; path: string | null }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <AgentHighlightProvider
      convKey="conv-1"
      transcriptPath={path}
      tool={tool}
      scrollRef={scrollRef}
    >
      <div className="agent-scroll" ref={scrollRef}>
        <div className="agent-msg agent-msg-assistant">
          <AssistantText text={`这是一段${QUOTE}的正文`} hlEntry={0} hlStep={0} />
        </div>
      </div>
    </AgentHighlightProvider>
  );
}

let root: Root | null = null;

function mount(tool: boolean, path: string | null): void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  flushSync(() => root?.render(<Fixture tool={tool} path={path} />));
}

function selectQuote(): void {
  const text = document.querySelector(".agent-md-text p")?.firstChild as Text;
  const start = (text.nodeValue ?? "").indexOf(QUOTE);
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, start + QUOTE.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function mouseUp(): void {
  const scroll = document.querySelector(".agent-scroll") as HTMLElement;
  scroll.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 0, clientY: 0 }));
}

/** The transcript record path of one test session (the sidecar sits beside it). */
function record(name: string): string {
  return `/fake/home/projects/demo/${name}.jsonl`;
}

function stored(name: string): { highlights?: { quote: string }[] } {
  const raw = fakeVault.homeFiles.get(`projects/demo/${name}.annotations.json`);
  return JSON.parse(raw ?? "{}") as { highlights?: { quote: string }[] };
}

beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    writable: true,
    value(this: Range) {
      return this.toString().includes(QUOTE)
        ? rectList(rect(10, 20, 60, 16))
        : rectList(rect(0, 0, 8, 8));
    },
  });
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.replaceChildren();
  window.getSelection()?.removeAllRanges();
});

describe("highlighting markdown prose", () => {
  it("turns a selection into a stored highlight and draws it", async () => {
    const path = record("create");
    mount(true, path);
    selectQuote();
    mouseUp();
    await vi.waitFor(() => expect(document.querySelector(".agent-hl-mark")).not.toBeNull());
    await Promise.resolve();
    flushAgentHighlights();
    await vi.waitFor(() => expect(stored("create").highlights).toHaveLength(1));
    expect(stored("create").highlights?.[0]?.quote).toBe(QUOTE);
    expect(document.querySelector(".agent-hl-mark")?.getAttribute("data-hl-id")).toBeTruthy();
  });

  it("removes a highlight when its mark is clicked", async () => {
    const path = record("remove");
    mount(true, path);
    selectQuote();
    mouseUp();
    await vi.waitFor(() => expect(document.querySelector(".agent-hl-mark")).not.toBeNull());
    window.getSelection()?.removeAllRanges();
    // The stubbed mark box sits at (0,0) in jsdom.
    mouseUp();
    await vi.waitFor(() => expect(document.querySelector(".agent-hl-mark")).toBeNull());
    await Promise.resolve();
    flushAgentHighlights();
    await vi.waitFor(() => expect(stored("remove").highlights).toHaveLength(0));
  });

  it("keeps the ordinary selection when the tool is off", async () => {
    const path = record("off");
    mount(false, path);
    selectQuote();
    mouseUp();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector(".agent-hl-mark")).toBeNull();
    expect(fakeVault.homeFiles.get("projects/demo/off.annotations.json")).toBeUndefined();
  });

  it("mounts no mark layer or observer for a message without highlights", () => {
    // Every prose block of a switched-in conversation mounts at once; without
    // highlights neither the layer nor its ResizeObserver may exist.
    mount(false, record("empty"));
    expect(document.querySelector(".agent-hl-layer")).toBeNull();
  });

  it("restores a session's highlights and draws the ones that still match", async () => {
    const path = record("restore");
    fakeVault.homeFiles.set(
      "projects/demo/restore.annotations.json",
      JSON.stringify({
        version: 1,
        highlights: [
          {
            id: "hl-a",
            target: { kind: "md", entry: 0, step: 0 },
            quote: QUOTE,
            prefix: "",
            suffix: "",
            offset: 0,
            createdAt: 1,
          },
          {
            id: "hl-b",
            target: { kind: "md", entry: 0, step: 0 },
            quote: "已经被改写的文字",
            prefix: "",
            suffix: "",
            offset: 0,
            createdAt: 1,
          },
        ],
      }),
    );
    mount(false, path);
    await vi.waitFor(() => expect(document.querySelector(".agent-hl-mark")).not.toBeNull());
    const marks = document.querySelectorAll(".agent-hl-mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]?.getAttribute("data-hl-id")).toBe("hl-a");
  });
});
