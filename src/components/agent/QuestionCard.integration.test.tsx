import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQuestionCard, type PendingQuestion } from "./QuestionCard";

/**
 * The question card: one question at a time under a horizontal question list,
 * a custom input row at the end of every question, and the vim channel (j/k
 * across options → input → bottom action, Enter picks/starts typing, Esc
 * leaves the input). The preview pane is single-select only and always
 * mounted when a question has previews, so hover/focus cannot reflow the list.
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
      options: [{ label: "A", preview: "preview A" }, { label: "B" }],
    },
  ],
};

const FLOW: PendingQuestion = {
  sessionId: "s",
  id: "flow",
  questions: [
    {
      question: "First?",
      header: "First",
      options: [{ label: "Alpha" }, { label: "Beta" }],
    },
    {
      question: "Second?",
      header: "Second",
      options: [{ label: "One" }, { label: "Two" }],
    },
  ],
};

let root: Root | null = null;
let host: HTMLElement | null = null;

async function mount(
  pending: PendingQuestion,
  onSubmit: (answer: string) => void = vi.fn(),
): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(AgentQuestionCard, { pending, onSubmit }));
  });
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

function option(el: HTMLElement, label: string): HTMLButtonElement {
  const found = el.querySelector<HTMLButtonElement>(
    `.agent-question-option[data-option-label="${label}"]`,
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

function press(target: EventTarget | null, key: string): void {
  if (!(target instanceof Element)) throw new Error("no active element");
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function typeInto(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) throw new Error("no value setter");
  act(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the question card's preview", () => {
  it("focuses the first option on open and shows its preview", async () => {
    const el = await mount(SINGLE);
    expect(document.activeElement).toBe(option(el, "Two"));
    expect(pane(el).classList.contains("agent-md")).toBe(true);
    expect(pane(el).textContent).toContain("columns");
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

describe("one question at a time with a horizontal question list", () => {
  it("shows only the current question and switches from the tabs", async () => {
    const el = await mount(FLOW);
    expect(el.textContent).toContain("First?");
    expect(el.textContent).not.toContain("Second?");
    const tabs = el.querySelectorAll<HTMLButtonElement>(".agent-question-tab");
    expect(tabs.length).toBe(2);
    expect(tabs[0]?.classList.contains("is-current")).toBe(true);

    await act(async () => tabs[1]?.click());
    expect(el.textContent).toContain("Second?");
    expect(el.textContent).not.toContain("First?");
    expect(el.querySelectorAll(".agent-question-tab")[1]?.classList.contains("is-current")).toBe(
      true,
    );
    expect(document.activeElement).toBe(option(el, "One"));
  });
});

describe("the vim channel", () => {
  it("j/k moves through options, input and the bottom action", async () => {
    const el = await mount(FLOW);
    expect(document.activeElement).toBe(option(el, "Alpha"));
    press(document.activeElement, "j");
    expect(document.activeElement).toBe(option(el, "Beta"));
    press(document.activeElement, "j");
    expect(el.querySelector(".agent-question-custom")?.classList.contains("is-active")).toBe(true);
    press(document.activeElement, "j");
    const action = el.querySelector<HTMLButtonElement>(".agent-question-next");
    expect(action?.textContent).toBe("下一题");
    expect(document.activeElement).toBe(action);
    press(document.activeElement, "k");
    expect(el.querySelector(".agent-question-custom")?.classList.contains("is-active")).toBe(true);
    press(document.activeElement, "k");
    expect(document.activeElement).toBe(option(el, "Beta"));
  });

  it("Enter selects a single-select option and advances to the next question", async () => {
    const el = await mount(FLOW);
    press(document.activeElement, "Enter");
    expect(el.textContent).toContain("Second?");
    expect(el.textContent).not.toContain("First?");
    expect(document.activeElement).toBe(option(el, "One"));
    expect(el.querySelectorAll(".agent-question-tab")[0]?.classList.contains("is-answered")).toBe(
      true,
    );
  });

  it("on the last question Enter focuses the submit button, and Enter again submits", async () => {
    const onSubmit = vi.fn();
    const el = await mount(FLOW, onSubmit);
    press(document.activeElement, "Enter");
    press(document.activeElement, "j");
    press(document.activeElement, "Enter");
    const action = el.querySelector<HTMLButtonElement>(".agent-question-next");
    expect(action?.textContent).toBe("提交");
    expect(document.activeElement).toBe(action);
    expect(onSubmit).not.toHaveBeenCalled();
    press(document.activeElement, "Enter");
    expect(onSubmit).toHaveBeenCalledWith("First?\n→ Alpha\n\nSecond?\n→ Two");
  });

  it("the next button advances; it becomes submit on the last question", async () => {
    const El = await mount(FLOW);
    press(document.activeElement, "j");
    press(document.activeElement, "j");
    press(document.activeElement, "j"); // bottom action: 下一题
    press(document.activeElement, "Enter");
    expect(El.textContent).toContain("Second?");
    expect(document.activeElement).toBe(option(El, "One"));
    expect(El.querySelector<HTMLButtonElement>(".agent-question-next")?.textContent).toBe("提交");
  });

  it("the custom input is an option: Enter starts editing, Esc leaves, j reaches submit", async () => {
    const onSubmit = vi.fn();
    const el = await mount(FLOW, onSubmit);
    press(document.activeElement, "Enter"); // First? → Alpha, advance to Second?
    press(document.activeElement, "j"); // One → Two
    press(document.activeElement, "j"); // Two → custom input
    press(document.activeElement, "Enter"); // start editing
    const textarea = el.querySelector<HTMLTextAreaElement>(".agent-question-input");
    expect(textarea).not.toBeNull();
    if (!textarea) return;
    expect(document.activeElement).toBe(textarea);
    typeInto(textarea, "custom answer");
    press(textarea, "Escape");
    expect(el.querySelector(".agent-question-input")).toBeNull();
    expect(el.textContent).toContain("custom answer");
    expect(el.querySelector(".agent-question-custom")?.classList.contains("is-active")).toBe(true);
    press(document.activeElement, "j");
    const action = el.querySelector<HTMLButtonElement>(".agent-question-next");
    expect(document.activeElement).toBe(action);
    press(document.activeElement, "Enter");
    expect(onSubmit).toHaveBeenCalledWith("First?\n→ Alpha\n\nSecond?\n→ custom answer");
  });

  it("keeps Esc inside the input while an IME composition is active", async () => {
    const el = await mount(SINGLE);
    press(document.activeElement, "j");
    press(document.activeElement, "j");
    press(document.activeElement, "j"); // custom input
    press(document.activeElement, "Enter");
    const textarea = el.querySelector<HTMLTextAreaElement>(".agent-question-input");
    if (!textarea) throw new Error("textarea missing");
    act(() => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    press(textarea, "Escape");
    expect(el.querySelector(".agent-question-input")).not.toBeNull();
    act(() => {
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    press(textarea, "Escape");
    expect(el.querySelector(".agent-question-input")).toBeNull();
  });
});

describe("multi-select", () => {
  it("Enter toggles options without leaving the question, and submit collects them", async () => {
    const onSubmit = vi.fn();
    const el = await mount(MULTI, onSubmit);
    expect(document.activeElement).toBe(option(el, "A"));
    press(document.activeElement, "Enter");
    expect(option(el, "A").classList.contains("is-picked")).toBe(true);
    expect(document.activeElement).toBe(option(el, "A"));
    press(document.activeElement, "j");
    press(document.activeElement, "Enter");
    expect(option(el, "B").classList.contains("is-picked")).toBe(true);

    const action = el.querySelector<HTMLButtonElement>(".agent-question-next");
    expect(action?.textContent).toBe("提交");
    await act(async () => action?.click());
    expect(onSubmit).toHaveBeenCalledWith("Pick several\n→ A, B");
  });
});
