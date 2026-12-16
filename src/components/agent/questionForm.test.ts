import { describe, expect, it } from "vitest";
import {
  actionIndex,
  actionLabel,
  allAnswered,
  answerValues,
  draftOf,
  formatAnswers,
  inputIndex,
  isAnswered,
  itemCount,
  moveActive,
  setCustom,
  stateAfterSingleSelect,
  stateForNextQuestion,
  toggleOption,
  type QuestionDrafts,
  type QuestionShape,
} from "./questionForm";

const SINGLE: QuestionShape = {
  question: "Which layout?",
  options: [{ label: "Two" }, { label: "Three" }],
};

const MULTI: QuestionShape = {
  question: "Which features?",
  multiSelect: true,
  options: [{ label: "A" }, { label: "B" }],
};

describe("draft rules", () => {
  it("defaults to an empty draft and reports answers from options or text", () => {
    expect(draftOf({}, 0)).toEqual({ selected: [], custom: "" });
    expect(isAnswered({}, 0)).toBe(false);
    expect(isAnswered({ 0: { selected: [], custom: "   " } }, 0)).toBe(false);
    expect(isAnswered({ 0: { selected: ["A"], custom: "" } }, 0)).toBe(true);
    expect(isAnswered({ 0: { selected: [], custom: "free" } }, 0)).toBe(true);
  });

  it("single-select picks replace the option and clear custom text", () => {
    const first = toggleOption(SINGLE, { selected: [], custom: "typed" }, "Two");
    expect(first).toEqual({ selected: ["Two"], custom: "" });
    const second = toggleOption(SINGLE, first, "Three");
    expect(second).toEqual({ selected: ["Three"], custom: "" });
  });

  it("multi-select toggles a label and keeps custom text", () => {
    const draft = { selected: ["A"], custom: "note" };
    expect(toggleOption(MULTI, draft, "B")).toEqual({
      selected: ["A", "B"],
      custom: "note",
    });
    expect(toggleOption(MULTI, draft, "A")).toEqual({ selected: [], custom: "note" });
  });

  it("typing a custom answer replaces a single-select pick but keeps multi picks", () => {
    expect(setCustom(SINGLE, { selected: ["Two"], custom: "" }, "mine")).toEqual({
      selected: [],
      custom: "mine",
    });
    expect(setCustom(MULTI, { selected: ["A"], custom: "" }, "mine")).toEqual({
      selected: ["A"],
      custom: "mine",
    });
  });

  it("formats answers with the typed value trimmed and without duplicates", () => {
    const drafts: QuestionDrafts = {
      0: { selected: ["Two"], custom: "" },
      1: { selected: ["A"], custom: "B" },
      2: { selected: [], custom: "  free  " },
    };
    expect(answerValues(drafts[1]!)).toEqual(["A", "B"]);
    expect(answerValues({ selected: ["A"], custom: " A " })).toEqual(["A"]);
    expect(
      formatAnswers([SINGLE, MULTI, { question: "Other?", options: [{ label: "x" }] }], drafts),
    ).toBe("Which layout?\n→ Two\n\nWhich features?\n→ A, B\n\nOther?\n→ free");
  });

  it("omits unanswered questions and requires every question before submit", () => {
    const questions = [SINGLE, MULTI];
    expect(formatAnswers(questions, { 0: { selected: ["Two"], custom: "" } })).toBe(
      "Which layout?\n→ Two",
    );
    expect(allAnswered(questions, { 0: { selected: ["Two"], custom: "" } })).toBe(false);
    expect(
      allAnswered(questions, {
        0: { selected: ["Two"], custom: "" },
        1: { selected: [], custom: "free" },
      }),
    ).toBe(true);
  });
});

describe("vim channel geometry", () => {
  it("puts the custom input and the action button after the options", () => {
    expect(inputIndex(SINGLE)).toBe(2);
    expect(actionIndex(SINGLE)).toBe(3);
    expect(itemCount(SINGLE)).toBe(4);
  });

  it("clamps j/k movement to the first option and the action button", () => {
    expect(moveActive(0, 4, -1)).toBe(0);
    expect(moveActive(0, 4, 1)).toBe(1);
    expect(moveActive(3, 4, 1)).toBe(3);
    expect(moveActive(3, 4, -1)).toBe(2);
    expect(moveActive(0, 0, 1)).toBe(0);
  });

  it("single-select Enter advances to the next question, or focuses submit on the last", () => {
    expect(stateAfterSingleSelect(0, 2, SINGLE)).toEqual({ questionIndex: 1, active: 0 });
    expect(stateAfterSingleSelect(1, 2, SINGLE)).toEqual({ questionIndex: 1, active: 3 });
    expect(stateAfterSingleSelect(0, 1, SINGLE)).toEqual({ questionIndex: 0, active: 3 });
  });

  it("the bottom action advances without passing the last question", () => {
    expect(stateForNextQuestion(0, 3)).toEqual({ questionIndex: 1, active: 0 });
    expect(stateForNextQuestion(2, 3)).toEqual({ questionIndex: 2, active: 0 });
  });

  it("labels the last question's action as submit", () => {
    expect(actionLabel(0, 2)).toBe("下一题");
    expect(actionLabel(1, 2)).toBe("提交");
    expect(actionLabel(0, 1)).toBe("提交");
  });
});
