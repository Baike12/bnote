/**
 * The question card's form model: drafts, answers and keyboard navigation.
 *
 * The card is a one-question-at-a-time form over `ask_user_question`'s JSON.
 * Keeping the rules here (rather than inside the React wiring) lets the vim
 * channel and the answer format be locked by node tests.
 */

export interface QuestionOptionShape {
  label: string;
  description?: string;
  preview?: string;
}

export interface QuestionShape {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOptionShape[];
}

export interface QuestionDraft {
  /** Picked option labels; a single-select draft holds at most one. */
  selected: string[];
  /** Free-text answer typed into the custom input row. */
  custom: string;
}

export type QuestionDrafts = Record<number, QuestionDraft>;

export interface NavigationState {
  questionIndex: number;
  active: number;
}

export function draftOf(drafts: QuestionDrafts, index: number): QuestionDraft {
  return drafts[index] ?? { selected: [], custom: "" };
}

export function isAnswered(drafts: QuestionDrafts, index: number): boolean {
  const draft = draftOf(drafts, index);
  return draft.selected.length > 0 || draft.custom.trim().length > 0;
}

export function allAnswered(questions: readonly QuestionShape[], drafts: QuestionDrafts): boolean {
  return questions.every((_, index) => isAnswered(drafts, index));
}

export function toggleOption(
  question: QuestionShape,
  draft: QuestionDraft,
  label: string,
): QuestionDraft {
  if (question.multiSelect) {
    const has = draft.selected.includes(label);
    return {
      selected: has
        ? draft.selected.filter((value) => value !== label)
        : [...draft.selected, label],
      custom: draft.custom,
    };
  }
  // Single-select: one option owns the answer, so the custom text is dropped.
  return { selected: [label], custom: "" };
}

export function setCustom(
  question: QuestionShape,
  draft: QuestionDraft,
  custom: string,
): QuestionDraft {
  // Single-select: the typed answer replaces any picked option; multi-select
  // keeps the checked options alongside the text.
  return { selected: question.multiSelect ? draft.selected : [], custom };
}

export function answerValues(draft: QuestionDraft): string[] {
  const values = [...draft.selected];
  const custom = draft.custom.trim();
  if (custom && !values.includes(custom)) values.push(custom);
  return values;
}

export function formatAnswers(questions: readonly QuestionShape[], drafts: QuestionDrafts): string {
  return questions
    .map((question, index) => {
      const values = answerValues(draftOf(drafts, index));
      return values.length > 0 ? `${question.question}\n→ ${values.join(", ")}` : null;
    })
    .filter((line): line is string => line !== null)
    .join("\n\n");
}

/** The custom input row sits after the options. */
export function inputIndex(question: QuestionShape): number {
  return question.options.length;
}

/** The bottom next/submit button sits after the custom input row. */
export function actionIndex(question: QuestionShape): number {
  return question.options.length + 1;
}

export function itemCount(question: QuestionShape): number {
  return question.options.length + 2;
}

export function moveActive(active: number, count: number, direction: 1 | -1): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, active + direction));
}

/**
 * Where a single-select Enter lands: the next question's first option, or —
 * on the last question — the submit button, so a second Enter is the explicit
 * submit instead of an implicit one.
 */
export function stateAfterSingleSelect(
  questionIndex: number,
  questionCount: number,
  question: QuestionShape,
): NavigationState {
  if (questionIndex >= questionCount - 1) {
    return { questionIndex, active: actionIndex(question) };
  }
  return { questionIndex: questionIndex + 1, active: 0 };
}

export function stateForNextQuestion(
  questionIndex: number,
  questionCount: number,
): NavigationState {
  const last = Math.max(questionCount - 1, 0);
  return { questionIndex: Math.min(questionIndex + 1, last), active: 0 };
}

export function actionLabel(questionIndex: number, questionCount: number): string {
  return questionIndex >= questionCount - 1 ? "提交" : "下一题";
}
