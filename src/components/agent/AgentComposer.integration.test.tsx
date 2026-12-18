/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { isolateHistory, undo } from "@codemirror/commands";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentComposer, type ComposerController } from "./AgentComposer";
import { imageToken } from "@/agent/attachments";
import type { SkillHint } from "@/agent/skillChip";
import type { AgentImage } from "@/study/agentImages";

/**
 * The composer's attachment row end to end: the images are characters in the
 * editor's document (so the keyboard can delete them), drawn as thumbnails,
 * and the shape filter keeps text out of the row.
 */

const hosts: HTMLDivElement[] = [];

if (typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", { value: () => [] });
}

const image = (data: string): AgentImage => ({ mediaType: "image/png", data });

async function mount(skillInput: readonly (string | SkillHint)[] = []): Promise<{
  controller: ComposerController;
  host: HTMLDivElement;
  unmount: () => Promise<void>;
}> {
  const skills: SkillHint[] = skillInput.map((s) =>
    typeof s === "string" ? { name: s, argumentHint: "", argumentNames: [] } : s,
  );
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const controllerRef: { current: ComposerController | null } = { current: null };
  const composing = { current: false };
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(AgentComposer, {
        controller: controllerRef,
        composing,
        placeholder: "询问当前内容…",
        readOnly: false,
        skills,
        onChange: () => {},
        onBlur: () => {},
        onKeyDownCapture: () => {},
        onPasteCapture: () => {},
      }),
    );
  });
  const controller = controllerRef.current;
  if (!controller) throw new Error("composer did not mount");
  return {
    controller,
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe("the attachment row lives in the document", () => {
  it("inserts one token per image above the prompt and starts the caret below it", async () => {
    const { controller, unmount } = await mount();
    act(() => controller.insertImages([image("AAAA"), image("BBBB")]));
    expect(controller.text()).toBe("");
    expect(controller.images()).toHaveLength(2);
    // One space between images: each is one word for vim's w/e/b.
    expect(controller.rawText()).toBe(`${imageToken(0)} ${imageToken(1)}\n`);
    // The caret sits at the prompt's start, below the row.
    expect(controller.selection().from).toBe(4);
    await unmount();
  });

  it("draws each token as a thumbnail", async () => {
    const { controller, host, unmount } = await mount();
    act(() => controller.insertImages([image("AAAA")]));
    expect(host.querySelectorAll(".agent-attach-thumb")).toHaveLength(1);
    act(() => controller.insertImages([image("BBBB")]));
    expect(host.querySelectorAll(".agent-attach-thumb")).toHaveLength(2);
    await unmount();
  });

  it("removes the most recent image, and the row with it", async () => {
    const { controller, unmount } = await mount();
    act(() => controller.insertImages([image("AAAA"), image("BBBB")]));
    act(() => controller.removeLastImage());
    expect(controller.images()).toHaveLength(1);
    expect(controller.rawText()).toBe(`${imageToken(0)}\n`);
    act(() => controller.removeLastImage());
    expect(controller.images()).toHaveLength(0);
    // The empty row's separator is gone too: the box is empty again.
    expect(controller.rawText()).toBe("");
    await unmount();
  });

  it("refuses text typed into the row, and accepts it in the prompt", async () => {
    const { controller, unmount } = await mount();
    act(() => controller.insertImages([image("AAAA")]));
    const view = controller.view();
    if (!view) throw new Error("no view");
    const rowLength = 1;
    act(() => {
      view.dispatch({ changes: { from: 0, insert: "x" } });
    });
    expect(controller.rawText()).toBe(`${imageToken(0)}\n`);
    act(() => {
      view.dispatch({ changes: { from: rowLength + 1, insert: "问题" } });
    });
    expect(controller.text()).toBe("问题");
    expect(controller.images()).toHaveLength(1);
    await unmount();
  });

  it("keeps the row's separator when the prompt's line break is deleted", async () => {
    const { controller, unmount } = await mount();
    act(() => controller.insertImages([image("AAAA")]));
    const view = controller.view();
    if (!view) throw new Error("no view");
    act(() => {
      view.dispatch({ changes: { from: 1, to: 2 } });
    });
    // Without the repair the row would be the whole document and the prompt
    // would have nowhere to start.
    expect(controller.rawText()).toBe(`${imageToken(0)}\n`);
    expect(controller.selection().from).toBe(2);
    await unmount();
  });

  it("brings a deleted image back on undo", async () => {
    const { controller, unmount } = await mount();
    act(() => controller.insertImages([image("AAAA")]));
    const view = controller.view();
    if (!view) throw new Error("no view");
    // A deliberate delete, in its own undo group (a real keystroke is always
    // seconds after the paste, which is what splits the history groups).
    act(() => {
      view.dispatch({
        changes: { from: 0, to: 1 },
        annotations: isolateHistory.of("full"),
        userEvent: "delete",
      });
    });
    expect(controller.images()).toHaveLength(0);
    // The token registry keeps a removed image alive, so undo restores the
    // picture and not an empty thumbnail slot.
    act(() => {
      undo(view);
    });
    expect(controller.rawText()).toBe(`${imageToken(0)}\n`);
    expect(controller.images()).toHaveLength(1);
    await unmount();
  });

  it("restores text and images together", async () => {
    const { controller, unmount } = await mount();
    act(() => controller.setContent("上一条消息", [image("AAAA")]));
    expect(controller.text()).toBe("上一条消息");
    expect(controller.images()).toHaveLength(1);
    expect(controller.selection().from).toBe(controller.rawText().length);
    await unmount();
  });
});

/**
 * The skill pill: `/name` is sent as typed and the model loads the skill with
 * the Skill tool, so the box itself shows that a skill is selected (ZCode's
 * mention chip). The document is never rewritten; only the command's slash is
 * collapsed, so the pill reads as the name.
 */
describe("a prompt that opens with a skill name", () => {
  it("marks the name the user can pick", async () => {
    const { controller, host, unmount } = await mount(["structured-explainer"]);
    act(() => controller.setText("/structured-explainer 解释这个项目"));
    const chip = host.querySelector(".agent-skill-chip");
    expect(chip?.textContent).toBe("structured-explainer");
    // The mark is a decoration: the text is still plain and editable.
    expect(controller.rawText()).toBe("/structured-explainer 解释这个项目");
    await unmount();
  });

  it("leaves a word that is not a listed skill alone", async () => {
    const { controller, host, unmount } = await mount(["structured-explainer"]);
    act(() => controller.setText("/data/2026 看一下"));
    expect(host.querySelector(".agent-skill-chip")).toBeNull();
    await unmount();
  });

  it("drops the mark while the name is still being typed", async () => {
    const { controller, host, unmount } = await mount(["structured-explainer"]);
    act(() => controller.setText("/structured"));
    expect(host.querySelector(".agent-skill-chip")).toBeNull();
    act(() => controller.setText("/structured-explainer"));
    expect(host.querySelector(".agent-skill-chip")?.textContent).toBe("structured-explainer");
    await unmount();
  });

  it("finds the name below the attachment row", async () => {
    const { controller, host, unmount } = await mount(["structured-explainer"]);
    act(() => controller.setContent("/structured-explainer 解释", [image("AAAA")]));
    expect(host.querySelector(".agent-skill-chip")?.textContent).toBe("structured-explainer");
    await unmount();
  });
});

describe("the skill argument hint is ghost text in the prompt box", () => {
  it("shows the static argument-hint on the first trailing space and never enters the document", async () => {
    const { controller, host, unmount } = await mount([
      { name: "html-blog", argumentHint: "<路径> [格式]", argumentNames: [] },
    ]);
    act(() => controller.setText("/html-blog "));
    expect(host.querySelector(".agent-skill-hint")?.textContent).toBe("<路径> [格式]");
    expect(controller.rawText()).toBe("/html-blog ");
    // Without the trailing space no hint is shown, as in CC.
    act(() => controller.setText("/html-blog"));
    expect(host.querySelector(".agent-skill-hint")).toBeNull();
    act(() => controller.setText("/html-blog a.md"));
    expect(host.querySelector(".agent-skill-hint")).toBeNull();
    await unmount();
  });

  it("walks the remaining placeholders as arguments are typed", async () => {
    const { controller, host, unmount } = await mount([
      { name: "html-blog", argumentHint: "", argumentNames: ["目标", "格式"] },
    ]);
    act(() => controller.setText("/html-blog "));
    expect(host.querySelector(".agent-skill-hint")?.textContent).toBe("[目标] [格式]");
    act(() => controller.setText("/html-blog a.md "));
    expect(host.querySelector(".agent-skill-hint")?.textContent).toBe("[格式]");
    act(() => controller.setText("/html-blog a.md md "));
    expect(host.querySelector(".agent-skill-hint")).toBeNull();
    await unmount();
  });

  it("clears the hint when the prompt is not the skill command", async () => {
    const { controller, host, unmount } = await mount([
      { name: "html-blog", argumentHint: "<路径>", argumentNames: [] },
    ]);
    act(() => controller.setText("看看 /html-blog "));
    expect(host.querySelector(".agent-skill-hint")).toBeNull();
    act(() => controller.setText("/unknown "));
    expect(host.querySelector(".agent-skill-hint")).toBeNull();
    await unmount();
  });
});
