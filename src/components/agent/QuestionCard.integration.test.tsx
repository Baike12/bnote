import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQuestionCard, type PendingQuestion } from "./QuestionCard";

/**
 * The question card's preview pane: single-select only, driven by hover/focus
 * (not by the pick, so alternatives stay comparable after choosing one), and
 * always mounted so showing or hiding it cannot reflow the option under the
 * pointer. The preview is model text: it must be rendered, never executed.
 */

const SINGLE: PendingQuestion = {
  sessionId: "s",
  id: "q",
  questions: [
    {
      question: "Which layout?",
      header: "Layout",
      options: [
        { label: "Two", preview: "**two** columns" },
        {
          label: "Three",
          preview: "<script>alert(1)</script>\n\n| a | b |\n| - | - |\n| 1 | 2 |",
        },
        { label: "Plain" },
      ],
    },
  ],
};

const MULTI: PendingQuestion = {
  sessionId: "s",
  id: "qm",
  questions: [
    {
      question: "Pick several",
      multiSelect: true,
      options: [{ label: "A", preview: "preview A" }],
    },
  ],
};

let root: Root | null = null;
let host: HTMLElement | null = null;

async function mount(pending: PendingQuestion): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(AgentQuestionCard, { pending, onSubmit: vi.fn() }));
  });
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host = null;
});

function option(el: HTMLElement, label: string): HTMLButtonElement {
  const found = [...el.querySelectorAll<HTMLButtonElement>(".agent-question-option")].find(
    (button) => button.textContent === label,
  );
  if (!found) throw new Error(`missing option ${label}`);
  return found;
}

function pane(el: HTMLElement): HTMLElement {
  const found = el.querySelector<HTMLElement>(".agent-question-preview");
  if (!found) throw new Error("the preview pane is not mounted");
  return found;
}

function hover(el: HTMLElement, label: string): void {
  option(el, label).dispatchEvent(
    new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }),
  );
}

describe("the question card's preview", () => {
  it("reserves the pane before anything is focused, so options do not reflow", async () => {
    const el = await mount(SINGLE);
    expect(pane(el).classList.contains("is-empty")).toBe(true);
    expect(pane(el).classList.contains("agent-md")).toBe(true);
  });

  it("follows hover after a pick instead of freezing on the picked option", async () => {
    const el = await mount(SINGLE);
    await act(async () => option(el, "Two").click());
    expect(pane(el).textContent).toContain("columns");
    await act(async () => hover(el, "Three"));
    expect(pane(el).textContent).not.toContain("columns");
    const table = pane(el).querySelector("table");
    expect(table, "markdown tables are styled content, not raw pipes").not.toBeNull();
    // The script tag is escaped before markdown rules run.
    expect(pane(el).innerHTML).not.toContain("<script");
  });

  it("shows nothing for an option without a preview", async () => {
    const el = await mount(SINGLE);
    await act(async () => hover(el, "Plain"));
    expect(pane(el).classList.contains("is-empty")).toBe(true);
  });

  it("has no pane at all on a multi-select question", async () => {
    const el = await mount(MULTI);
    expect(el.querySelector(".agent-question-preview")).toBeNull();
  });
});
