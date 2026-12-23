import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerController } from "./AgentComposer";
import type { Conv } from "./model";
import type { PanelEditing } from "./useSendPath";
import type { useSessionFlow } from "./useSessionFlow";
import { useEditPath } from "./useEditPath";

/**
 * `EntryRow` is memoized and receives `forkFrom` / `beginEdit` directly. The
 * active conversation object is replaced on every stream delta, so capturing
 * it in those callbacks' dependencies gave every row new props every frame
 * and re-rendered the whole visible transcript while an agent was streaming.
 */

function conv(key: string, text: string): Conv {
  return {
    key,
    sessionId: `session-${key}`,
    entries: [{ role: "user", text, at: 1, items: null }],
    label: key,
    parent: null,
    basedOn: "",
    forkAt: 0,
    titleSource: "first-message",
    mcpErrors: [],
    transcriptPath: null,
    sessionFileId: null,
    model: null,
    usage: null,
    compacting: null,
    todos: [],
    goal: null,
  };
}

const controller: ComposerController = {
  focus: () => {},
  text: () => "draft",
  rawText: () => "draft",
  setText: () => {},
  setContent: () => {},
  selection: () => ({ from: 0, to: 0 }),
  images: () => [],
  insertImages: () => {},
  removeLastImage: () => {},
  mode: () => null,
  enterInsert: () => {},
  view: () => null,
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("useEditPath callback identity", () => {
  it("keeps beginEdit and forkFrom stable across active-conv replacements and reads the latest conv", () => {
    const edits: PanelEditing[] = [];
    const startSession = vi.fn() as unknown as ReturnType<typeof useSessionFlow>["startSession"];
    let latest: ReturnType<typeof useEditPath> | null = null;
    const composerRef = { current: controller };
    const pendingImagesRef = { current: [] };
    const editSubmittingRef = { current: false };
    const noop = () => {};
    function Harness({ active }: { active: Conv }) {
      latest = useEditPath({
        activeConv: active,
        editing: null,
        setEditing: (value) => {
          if (value) edits.push(value);
        },
        composerRef,
        pendingImagesRef,
        setInput: noop,
        setPendingImages: noop,
        setSuggestTrigger: noop,
        editSubmittingRef,
        showToast: noop,
        startSession,
        setConvs: noop,
        openForked: noop,
        materialContent: null,
      });
      return null;
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const render = (active: Conv) => {
      act(() => {
        root?.render(createElement(Harness, { active }));
      });
    };
    render(conv("c1", "first"));
    const first = latest!;
    // A stream delta replaces the conversation object but not the selection.
    render({ ...conv("c1", "first"), entries: [...conv("c1", "first").entries] });
    expect(latest!.beginEdit).toBe(first.beginEdit);
    expect(latest!.forkFrom).toBe(first.forkFrom);

    // The callback still edits the conversation that is active now.
    render(conv("c2", "second"));
    act(() => latest!.beginEdit(0));
    expect(edits).toHaveLength(1);
    expect(edits[0]?.convKey).toBe("c2");
  });
});
