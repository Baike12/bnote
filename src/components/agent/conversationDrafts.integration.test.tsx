/**
 * @vitest-environment jsdom
 */
import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setConfigSnapshot } from "@/state/appStore";
import { resetAgentDrafts } from "./agentDrafts";
import { AgentComposer, type ComposerController } from "./AgentComposer";
import type { Conv } from "./model";
import { useConversationDrafts, type ConversationDraftsController } from "./useConversationDrafts";
import type { AgentImage } from "@/study/agentImages";

/**
 * The composer's draft contract across conversation switches (the view is
 * reused, the conversations change): every conversation — a saved session, a
 * fresh unsent session, an auxiliary fork — keeps its own unsent text and
 * images; leaving an open edit abandons it and restores that conversation's
 * draft; an open edit's text never overwrites the stored draft.
 */

if (typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", { value: () => [] });
}

const hosts: HTMLDivElement[] = [];

type Control = {
  drafts: ConversationDraftsController | null;
  getComposer: () => ComposerController | null;
  editingRef: { current: { convKey: string } | null };
  getInput: () => string;
  getImages: () => AgentImage[];
};

function makeConv(key: string, patch: Partial<Conv> = {}): Conv {
  return {
    key,
    sessionId: `live-${key}`,
    entries: [],
    label: key,
    parent: null,
    basedOn: "",
    forkAt: 0,
    titleSource: "first-message",
    mcpErrors: [],
    transcriptPath: null,
    sessionFileId: `rec-${key}`,
    model: null,
    selection: null,
    usage: null,
    compacting: null,
    todos: [],
    goal: null,
    ...patch,
  };
}

function Harness({
  scopeKey,
  conv,
  control,
}: {
  scopeKey: string;
  conv: Conv | null;
  control: Control;
}) {
  const composerRef = useRef<ComposerController | null>(null);
  const composingRef = useRef(false);
  const editingRef = control.editingRef;
  const [input, setInput] = useState("");
  const [images, setImages] = useState<AgentImage[]>([]);
  control.getInput = () => input;
  control.getImages = () => images;

  const drafts = useConversationDrafts({
    scopeKey,
    conv,
    composerRef,
    editingRef,
    clearEditing: () => {
      editingRef.current = null;
    },
    fallback: () => ({ text: input, images }),
    onLoad: (draft) => {
      setInput(draft?.text ?? "");
      setImages(draft?.images ?? []);
    },
  });
  control.drafts = drafts;
  control.getComposer = () => composerRef.current;

  return createElement(AgentComposer, {
    controller: composerRef,
    composing: composingRef,
    placeholder: "",
    readOnly: false,
    onChange: (_text, _caret, docChanged) => {
      if (!docChanged) return;
      const composer = composerRef.current;
      setInput(composer?.text() ?? "");
      setImages(composer?.images() ?? []);
      drafts.sync();
    },
    onBlur: () => {},
    onKeyDownCapture: () => {},
    onPasteCapture: () => {},
    onReady: drafts.markReady,
  });
}

async function mount(
  scopeKey: string,
  conv: Conv | null,
): Promise<{
  control: Control;
  root: ReturnType<typeof createRoot>;
  host: HTMLDivElement;
  show: (scopeKey: string, conv: Conv | null) => Promise<void>;
  unmount: () => Promise<void>;
}> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  const control: Control = {
    drafts: null,
    getComposer: () => null,
    editingRef: { current: null },
    getInput: () => "",
    getImages: () => [],
  };
  const render = (nextScope: string, nextConv: Conv | null) =>
    createElement(Harness, { scopeKey: nextScope, conv: nextConv, control });
  await act(async () => {
    root.render(render(scopeKey, conv));
  });
  return {
    control,
    root,
    host,
    show: async (nextScope, nextConv) => {
      await act(async () => {
        root.render(render(nextScope, nextConv));
      });
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function type(control: Control, text: string): void {
  act(() => control.getComposer()?.setText(text));
}

/** Types at the end of the document (keeps an attachment row intact). */
function append(control: Control, text: string): void {
  const view = control.getComposer()?.view();
  if (!view) throw new Error("no composer view");
  act(() => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
}

beforeEach(() => {
  setConfigSnapshot({});
  resetAgentDrafts();
});

afterEach(() => {
  resetAgentDrafts();
  for (const host of hosts.splice(0)) host.remove();
});

describe("the agent composer keeps a draft per conversation", () => {
  it("switching between two saved sessions keeps each one's text apart", async () => {
    const a = makeConv("a", { sessionFileId: "rec-a" });
    const b = makeConv("b", { sessionFileId: "rec-b" });
    const view = await mount("code|/p", a);
    type(view.control, "写 A 的问题");
    expect(view.control.getInput()).toBe("写 A 的问题");

    await view.show("code|/p", b);
    expect(view.control.getComposer()?.text()).toBe("");
    expect(view.control.getInput()).toBe("");
    type(view.control, "写 B 的问题");

    await view.show("code|/p", a);
    expect(view.control.getComposer()?.text()).toBe("写 A 的问题");
    expect(view.control.getInput()).toBe("写 A 的问题");

    await view.show("code|/p", b);
    expect(view.control.getComposer()?.text()).toBe("写 B 的问题");
    await view.unmount();
  });

  it("restores a saved session's draft after the family was rebuilt with a new conv key", async () => {
    const view = await mount("code|/p", makeConv("old-key", { sessionFileId: "rec-a" }));
    type(view.control, "重建后还在");
    // The restored family mints a new in-memory conv key for the same record.
    await view.show("code|/p", makeConv("new-key", { sessionFileId: "rec-a" }));
    expect(view.control.getComposer()?.text()).toBe("重建后还在");
    await view.unmount();
  });

  it("keeps a fresh session's draft across another session and a new + session", async () => {
    const fresh = makeConv("fresh-1", {
      fresh: true,
      sessionFileId: "rec-fresh",
      sessionId: "live-fresh",
    });
    const saved = makeConv("saved", { sessionFileId: "rec-saved" });
    const view = await mount("study|m1", fresh);
    type(view.control, "新会话里的草稿");

    await view.show("study|m1", saved);
    expect(view.control.getComposer()?.text()).toBe("");

    // "+ new session" starts another fresh conv with a new key: the scope's
    // pending new-session draft comes back.
    const freshAgain = makeConv("fresh-2", {
      fresh: true,
      sessionFileId: "rec-fresh-2",
      sessionId: "live-fresh-2",
    });
    await view.show("study|m1", freshAgain);
    expect(view.control.getComposer()?.text()).toBe("新会话里的草稿");
    await view.unmount();
  });

  it("keeps a fresh session's draft when its first entry moves it to a session slot", async () => {
    const fresh = makeConv("fresh-1", { fresh: true, sessionFileId: "rec-fresh", sessionId: "s" });
    const view = await mount("study|m1", fresh);
    type(view.control, "迁移前");
    // Same conv, same record: the first message arrived, so the draft moves
    // to the session slot with the live composer untouched.
    const started = makeConv("fresh-1", {
      fresh: true,
      sessionFileId: "rec-fresh",
      sessionId: "s",
      entries: [{ role: "user", text: "hi", at: 1, items: null }],
    });
    await view.show("study|m1", started);
    expect(view.control.getComposer()?.text()).toBe("迁移前");

    await view.show("study|m1", makeConv("other", { sessionFileId: "rec-other" }));
    await view.show("study|m1", started);
    expect(view.control.getComposer()?.text()).toBe("迁移前");
    await view.unmount();
  });

  it("keeps pasted images with the draft and does not leak them into another session", async () => {
    const a = makeConv("a", { sessionFileId: "rec-a" });
    const b = makeConv("b", { sessionFileId: "rec-b" });
    const view = await mount("code|/p", a);
    act(() => view.control.getComposer()?.insertImages([{ mediaType: "image/png", data: "AAAA" }]));
    append(view.control, "带图的问题");
    expect(view.control.getImages()).toHaveLength(1);

    await view.show("code|/p", b);
    expect(view.control.getComposer()?.text()).toBe("");
    expect(view.control.getComposer()?.images()).toHaveLength(0);

    await view.show("code|/p", a);
    expect(view.control.getComposer()?.text()).toBe("带图的问题");
    const restored = view.control.getComposer()?.images() ?? [];
    expect(restored).toHaveLength(1);
    expect(restored[0].data).toBe("AAAA");
    await view.unmount();
  });

  it("an open edit does not overwrite the draft and leaving restores the stashed draft", async () => {
    const a = makeConv("a", { sessionFileId: "rec-a" });
    const b = makeConv("b", { sessionFileId: "rec-b" });
    const view = await mount("code|/p", a);
    type(view.control, "原来的草稿");

    // Edit mode: the composer shows the message being rewritten.
    view.control.editingRef.current = { convKey: "a" };
    type(view.control, "正在改写的上一条");

    await view.show("code|/p", b);
    expect(view.control.getComposer()?.text()).toBe("");
    expect(view.control.editingRef.current).toBeNull();

    await view.show("code|/p", a);
    expect(view.control.getComposer()?.text()).toBe("原来的草稿");
    await view.unmount();
  });

  it("survives a panel unmount/remount for the same scope and conversation", async () => {
    const conv = makeConv("a", { sessionFileId: "rec-a" });
    const first = await mount("code|/p", conv);
    type(first.control, "面板销毁也要留住");
    await first.unmount();

    const second = await mount("code|/p", conv);
    expect(second.control.getComposer()?.text()).toBe("面板销毁也要留住");
    await second.unmount();
  });

  it("does not share drafts across scopes", async () => {
    const conv = makeConv("a", { sessionFileId: "rec-a" });
    const view = await mount("code|/p1", conv);
    type(view.control, "只属于 p1");
    await view.show("code|/p2", conv);
    expect(view.control.getComposer()?.text()).toBe("");
    await view.unmount();
  });
});
