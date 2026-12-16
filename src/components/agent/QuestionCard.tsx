import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { renderAgentMarkdown } from "@/study/agentMarkdown";
import {
  actionIndex,
  actionLabel,
  allAnswered,
  draftOf,
  formatAnswers,
  inputIndex,
  isAnswered,
  itemCount,
  moveActive,
  setCustom,
  stateAfterSingleSelect,
  toggleOption,
  type QuestionDraft,
  type QuestionDrafts,
} from "./questionForm";

export interface AskQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string; preview?: string }[];
}

/** `ask_user_question` is waiting for an answer. */
export interface PendingQuestion {
  sessionId: string;
  id: string;
  questions: AskQuestion[];
}

/**
 * `ask_user_question` arrives as unknown JSON: narrow it before rendering.
 */
export function parseQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const question = typeof record.question === "string" ? record.question : "";
    if (!question) continue;
    const options: { label: string; description?: string; preview?: string }[] = [];
    if (Array.isArray(record.options)) {
      for (const option of record.options) {
        if (!option || typeof option !== "object") continue;
        const entry = option as Record<string, unknown>;
        if (typeof entry.label !== "string") continue;
        options.push({
          label: entry.label,
          description: typeof entry.description === "string" ? entry.description : undefined,
          preview: typeof entry.preview === "string" ? entry.preview : undefined,
        });
      }
    }
    out.push({
      question,
      header: typeof record.header === "string" ? record.header : undefined,
      multiSelect: record.multiSelect === true,
      options,
    });
  }
  return out;
}

function isComposing(event: {
  nativeEvent: { isComposing?: boolean; keyCode?: number };
  keyCode?: number;
}): boolean {
  return (
    event.nativeEvent.isComposing === true ||
    event.nativeEvent.keyCode === 229 ||
    event.keyCode === 229
  );
}

/**
 * The card above the composer for `ask_user_question`.
 *
 * One question is shown at a time under a horizontal question list; every
 * question ends with a custom input row, and the bottom action is "下一题" or
 * "提交" on the last question. The vim channel treats the options, the input
 * row and the action as one j/k list: Enter picks (or starts editing the
 * input), and Esc leaves the input back to the list. The picks are local state
 * (the caller mounts it with `key={pending.id}`) and the answer is formatted
 * as "question → a, b" blocks, one per question.
 */
export function AgentQuestionCard({
  pending,
  onSubmit,
}: {
  pending: PendingQuestion;
  onSubmit: (answer: string) => void;
}) {
  const questions = pending.questions;
  const [drafts, setDrafts] = useState<QuestionDrafts>({});
  const [questionIndex, setQuestionIndex] = useState(0);
  // Active row inside the current question: options, then custom input, then
  // the bottom action button.
  const [active, setActive] = useState(0);
  const [editing, setEditing] = useState(false);
  // The preview follows the option under the pointer; keyboard focus is the
  // fallback so the active option stays visible when the pointer leaves.
  const [hovered, setHovered] = useState<string | null>(null);
  const composingRef = useRef(false);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const question = questions[questionIndex];

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      return;
    }
    itemRefs.current[active]?.focus();
  }, [questionIndex, active, editing]);

  const updateDraft = (index: number, update: (draft: QuestionDraft) => QuestionDraft) => {
    setDrafts((prev) => ({ ...prev, [index]: update(draftOf(prev, index)) }));
  };

  const goToQuestion = (index: number) => {
    if (index < 0 || index >= questions.length) return;
    setQuestionIndex(index);
    setActive(0);
    setEditing(false);
    setHovered(null);
  };

  const move = (direction: 1 | -1) => {
    if (!question) return;
    setHovered(null);
    setActive((current) => moveActive(current, itemCount(question), direction));
  };

  const pressAction = () => {
    if (!question) return;
    if (questionIndex >= questions.length - 1) {
      if (!allAnswered(questions, drafts)) return;
      onSubmit(formatAnswers(questions, drafts));
      return;
    }
    goToQuestion(questionIndex + 1);
  };

  const activate = () => {
    if (!question) return;
    const optionCount = question.options.length;
    if (active < optionCount) {
      const option = question.options[active];
      if (!option) return;
      updateDraft(questionIndex, (draft) => toggleOption(question, draft, option.label));
      if (question.multiSelect) return;
      setHovered(null);
      const next = stateAfterSingleSelect(questionIndex, questions.length, question);
      setQuestionIndex(next.questionIndex);
      setActive(next.active);
      setEditing(false);
      return;
    }
    if (active === inputIndex(question)) {
      setEditing(true);
      return;
    }
    if (active === actionIndex(question)) pressAction();
  };

  const pickOption = (label: string) => {
    if (!question) return;
    setEditing(false);
    updateDraft(questionIndex, (draft) => toggleOption(question, draft, label));
  };

  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (editing || !question) return;
    if (composingRef.current || isComposing(event)) return;
    switch (event.key) {
      case "j":
      case "ArrowDown":
        event.preventDefault();
        event.stopPropagation();
        move(1);
        return;
      case "k":
      case "ArrowUp":
        event.preventDefault();
        event.stopPropagation();
        move(-1);
        return;
      case "Enter":
        event.preventDefault();
        event.stopPropagation();
        activate();
        return;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        return;
      default:
        return;
    }
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    event.stopPropagation();
    if (composingRef.current || isComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setEditing(false);
    }
  };

  if (!question) {
    return (
      <div className="agent-approval" role="dialog" aria-label="模型提问">
        <div className="agent-approval-card" />
      </div>
    );
  }

  const draft = draftOf(drafts, questionIndex);
  const optionCount = question.options.length;
  const activeInput = active === inputIndex(question);
  const activeAction = active === actionIndex(question);
  const hasPreview = !question.multiSelect && question.options.some((option) => option.preview);
  const activeLabel =
    hovered ?? (active < optionCount ? question.options[active]?.label : undefined);
  const preview = question.multiSelect
    ? undefined
    : question.options.find((option) => option.label === activeLabel)?.preview;
  const customText = draft.custom.trim();
  const isLast = questionIndex >= questions.length - 1;
  const submitDisabled = isLast && !allAnswered(questions, drafts);

  return (
    <div className="agent-approval" role="dialog" aria-label="模型提问" onKeyDown={onCardKeyDown}>
      <div className="agent-approval-card">
        {questions.length > 1 && (
          <div className="agent-question-tabs" role="tablist" aria-label="问题列表">
            {questions.map((item, index) => {
              const current = index === questionIndex;
              const answered = isAnswered(drafts, index);
              return (
                <button
                  key={index}
                  type="button"
                  role="tab"
                  aria-selected={current}
                  tabIndex={-1}
                  data-question-tab={index}
                  className={`agent-question-tab${current ? " is-current" : ""}${
                    answered ? " is-answered" : ""
                  }`}
                  onClick={() => goToQuestion(index)}
                >
                  <span className="agent-question-tab-index">{index + 1}</span>
                  <span className="agent-question-tab-label">
                    {item.header || `问题 ${index + 1}`}
                  </span>
                  {answered && (
                    <span className="agent-question-tab-done" aria-label="已回答">
                      ✓
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div className="agent-question">
          <div className="agent-approval-head">
            <span className="agent-approval-title">
              {question.header || `问题 ${questionIndex + 1}`}
            </span>
            {questions.length > 1 && (
              <span className="agent-question-progress">
                {questionIndex + 1} / {questions.length}
              </span>
            )}
          </div>
          <p className="agent-question-text">{question.question}</p>
          <div className={`agent-question-body${hasPreview ? " is-preview" : ""}`}>
            <div
              className="agent-question-options"
              role={question.multiSelect ? "group" : "listbox"}
              aria-label={question.question}
              // Mouse leaving the option list returns the preview to the
              // active option; the pane itself stays mounted to avoid reflow.
              onMouseLeave={() => setHovered(null)}
            >
              {question.options.map((option, index) => {
                const picked = draft.selected.includes(option.label);
                const isActive = active === index;
                return (
                  <button
                    key={option.label}
                    type="button"
                    role={question.multiSelect ? "checkbox" : "option"}
                    aria-selected={question.multiSelect ? undefined : picked}
                    aria-checked={question.multiSelect ? picked : undefined}
                    tabIndex={-1}
                    data-option-label={option.label}
                    ref={(node) => {
                      itemRefs.current[index] = node;
                    }}
                    className={`agent-question-option${picked ? " is-picked" : ""}${
                      isActive ? " is-active" : ""
                    }`}
                    title={option.description}
                    onMouseEnter={() => setHovered(option.label)}
                    onClick={() => {
                      setActive(index);
                      pickOption(option.label);
                    }}
                  >
                    <span className="agent-question-option-num">{index + 1}.</span>
                    <span className="agent-question-option-body">
                      <span className="agent-question-option-label">{option.label}</span>
                      {option.description && (
                        <span className="agent-question-option-desc">{option.description}</span>
                      )}
                    </span>
                  </button>
                );
              })}

              <div
                className={`agent-question-option agent-question-custom${
                  activeInput ? " is-active" : ""
                }${customText ? " is-picked" : ""}`}
                role={question.multiSelect ? "checkbox" : "option"}
                aria-label="自定义回答"
                aria-selected={question.multiSelect ? undefined : Boolean(customText)}
                aria-checked={question.multiSelect ? Boolean(customText) : undefined}
                tabIndex={-1}
                ref={(node) => {
                  itemRefs.current[inputIndex(question)] = node;
                }}
                onClick={() => {
                  setActive(inputIndex(question));
                  setEditing(true);
                }}
              >
                <span className="agent-question-option-num">{optionCount + 1}.</span>
                {editing ? (
                  <textarea
                    ref={inputRef}
                    className="agent-question-input"
                    rows={1}
                    value={draft.custom}
                    placeholder="输入自定义回答…"
                    aria-label="自定义回答"
                    onFocus={() => setActive(inputIndex(question))}
                    onChange={(event) => {
                      const value = event.target.value;
                      updateDraft(questionIndex, (current) => setCustom(question, current, value));
                    }}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false;
                    }}
                    onKeyDown={onInputKeyDown}
                  />
                ) : (
                  <span
                    className={`agent-question-custom-text${customText ? "" : " is-placeholder"}`}
                  >
                    {customText ? draft.custom : "输入自定义回答…"}
                  </span>
                )}
              </div>
            </div>

            {hasPreview && (
              // Always mounted when the question has a preview: the pane's
              // width and height stay fixed, so moving the pointer between
              // options cannot reflow the list under the cursor.
              <div
                className={`agent-question-preview agent-md${preview ? "" : " is-empty"}`}
                // The renderer escapes every character before applying
                // markdown rules, so model text is never executed.
                dangerouslySetInnerHTML={{
                  __html: preview ? renderAgentMarkdown(preview) : "",
                }}
              />
            )}
          </div>
        </div>

        <div className="agent-approval-actions">
          <span className="agent-question-hint">j/k 移动 · Enter 选择/输入 · Esc 退出输入</span>
          <button
            type="button"
            tabIndex={-1}
            ref={(node) => {
              itemRefs.current[actionIndex(question)] = node;
            }}
            className={`agent-approval-allow agent-question-next${
              activeAction ? " is-active" : ""
            }`}
            disabled={submitDisabled}
            onClick={() => {
              setActive(actionIndex(question));
              pressAction();
            }}
          >
            {actionLabel(questionIndex, questions.length)}
          </button>
        </div>
      </div>
    </div>
  );
}
