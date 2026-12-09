import { useState } from "react";
import { renderAgentMarkdown } from "@/study/agentMarkdown";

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

/**
 * The card above the composer for `ask_user_question`. The picks are local
 * state (the caller mounts it with `key={pending.id}`), and the answer is
 * formatted as "question → a, b" blocks, one per question.
 */
export function AgentQuestionCard({
  pending,
  onSubmit,
}: {
  pending: PendingQuestion;
  onSubmit: (answer: string) => void;
}) {
  const [answers, setAnswers] = useState<Record<number, string[]>>({});
  // The preview pane follows the option under the pointer or keyboard focus;
  // a pick is only the fallback, so comparing alternatives after choosing one
  // does not require changing the answer.
  const [focused, setFocused] = useState<Record<number, string>>({});

  const clearFocused = (index: number) =>
    setFocused((prev) => {
      if (!(index in prev)) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });

  const toggle = (index: number, label: string) => {
    const q = pending.questions[index];
    setAnswers((prev) => {
      const current = prev[index] ?? [];
      const next = q?.multiSelect
        ? current.includes(label)
          ? current.filter((v) => v !== label)
          : [...current, label]
        : [label];
      return { ...prev, [index]: next };
    });
  };

  const answer = pending.questions
    .map((q, index) => {
      const picked = answers[index] ?? [];
      return picked.length > 0 ? `${q.question}\n→ ${picked.join(", ")}` : null;
    })
    .filter((line): line is string => line !== null)
    .join("\n\n");

  return (
    <div className="agent-approval" role="dialog" aria-label="模型提问">
      <div className="agent-approval-card">
        {pending.questions.map((q, index) => {
          const picked = answers[index] ?? [];
          return (
            <div key={index} className="agent-question">
              <div className="agent-approval-head">
                <span className="agent-approval-title">{q.header || `问题 ${index + 1}`}</span>
              </div>
              <p className="agent-question-text">{q.question}</p>
              {(() => {
                // CC's rule: a preview belongs to a single-select question.
                const hasPreview = !q.multiSelect && q.options.some((option) => option.preview);
                const activeLabel = focused[index] ?? picked[0];
                const preview = q.multiSelect
                  ? undefined
                  : q.options.find((option) => option.label === activeLabel)?.preview;
                return (
                  <div className={`agent-question-body${hasPreview ? " is-preview" : ""}`}>
                    <div
                      className="agent-question-options"
                      onMouseLeave={() => clearFocused(index)}
                    >
                      {q.options.map((option) => (
                        <button
                          key={option.label}
                          className={`agent-question-option${
                            picked.includes(option.label) ? " is-picked" : ""
                          }`}
                          title={option.description}
                          onMouseEnter={() =>
                            setFocused((prev) => ({ ...prev, [index]: option.label }))
                          }
                          onFocus={() => setFocused((prev) => ({ ...prev, [index]: option.label }))}
                          onClick={() => toggle(index, option.label)}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                    {hasPreview && (
                      // Always mounted when the question has a preview: the
                      // pane's width and height stay fixed, so moving the
                      // pointer between options cannot reflow the button under
                      // the cursor (which would retrigger mouseenter).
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
                );
              })()}
            </div>
          );
        })}
        <div className="agent-approval-actions">
          <button
            className="agent-approval-allow"
            disabled={pending.questions.some((_, index) => (answers[index] ?? []).length === 0)}
            onClick={() => onSubmit(answer)}
          >
            提交
          </button>
        </div>
      </div>
    </div>
  );
}
