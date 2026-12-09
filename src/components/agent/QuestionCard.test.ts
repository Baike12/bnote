import { describe, expect, it } from "vitest";
import { parseQuestions } from "./QuestionCard";

/**
 * `ask_user_question` is model output: the parser is the boundary between the
 * wire JSON and the card. The preview is part of that contract — an option
 * that carries one must render it, and an option without one must not.
 */
describe("parseQuestions", () => {
  it("keeps an option's preview and leaves its absence undefined", () => {
    const questions = parseQuestions([
      {
        question: "Which layout?",
        header: "Layout",
        options: [{ label: "Two columns", preview: "```\na | b\n```" }, { label: "Three columns" }],
      },
    ]);
    expect(questions[0]?.options[0]?.preview).toContain("```");
    expect(questions[0]?.options[1]?.preview).toBeUndefined();
    expect(questions[0]?.header).toBe("Layout");
  });

  it("drops non-string previews instead of rendering an object", () => {
    const questions = parseQuestions([
      { question: "Q?", options: [{ label: "A", preview: { html: "x" } }] },
    ]);
    expect(questions[0]?.options[0]?.preview).toBeUndefined();
  });
});
