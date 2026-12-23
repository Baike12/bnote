import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { workIcon, workStats, workStatsLabel } from "./turnStats";
import { applySectionToggle, openWhenSettled, openWhileStreaming } from "./turnWork";
import { useDisclosure } from "./transcriptDisclosure";
import { isSilentTool, workDurationLabel } from "./toolSummary";
import { answerStepIndex, finalText, formatSessionTime, type ChatEntry } from "./model";
import { writeClipboardText } from "@/lib/clipboard";
import { type AgentCards } from "./agentCards";
import { type SubagentRun } from "./subagents";
import { AssistantText, SettlingImage, TurnSteps } from "./transcriptCards";
import { turnCitations } from "@/invest/citations";
import { SCROLL_ROOT, holdViewOverBlock } from "./panelScroll";

/**
 * A compaction boundary: the rule across the transcript that says the model's
 * history was replaced by a summary at this point. The summary itself stays
 * collapsed until asked for — it is a model-generated digest, not a message
 * the reader wrote (Claude Code's "Conversation compacted" line and grok's
 * "earlier context (summarized)" divider behave the same way).
 */
function CompactRow({ entry }: { entry: ChatEntry }) {
  const [open, setOpen] = useState(false);
  const info = entry.compact;
  return (
    <div className="agent-compact">
      <button
        className="agent-compact-head"
        aria-expanded={open}
        title={open ? "收起压缩摘要" : "查看压缩摘要"}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="agent-compact-rule" aria-hidden="true" />
        <span className="agent-compact-pill">
          <svg
            className="agent-compact-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 7h16M4 12h16M4 17h10" />
          </svg>
          <span className="agent-compact-title">
            {info?.auto ? "上下文已自动压缩" : "上下文已压缩"}
          </span>
          {info && (
            <span className="agent-compact-meta">
              {info.before} 条 → {info.after} 条
              {entry.text ? (open ? " · 收起摘要" : " · 查看摘要") : ""}
            </span>
          )}
          {entry.text && (
            <svg
              className="agent-compact-chevron"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
          )}
        </span>
        <span className="agent-compact-rule" aria-hidden="true" />
      </button>
      {open && entry.text && (
        <div className="agent-compact-body">
          <p className="agent-compact-hint">压缩只影响模型携带的上下文,完整记录仍保留在这里。</p>
          <pre className="agent-compact-summary">{entry.text}</pre>
        </div>
      )}
    </div>
  );
}

/**
 * The collapsible around a turn's working process (ZCode's
 * ConversationWorkSegmentFlow): thinking, prose and tool cards live inside in
 * stream order, the final markdown stays outside and is always visible. While
 * the turn streams it is open ("工作中", ticking); when the turn ends it
 * auto-collapses to "已工作 N 秒" unless the user toggled the section by hand
 * — their choice wins, the same rule as ThinkingBlock. A turn that failed or
 * that the user stopped stays open to show why. The rules live in
 * `./turnWork.ts`; this component only feeds them the DOM events.
 */
export function TurnWork({
  entry,
  streaming,
  answer,
  disclosureKey,
  children,
}: {
  entry: ChatEntry;
  streaming: boolean;
  /** Whether the turn ends on an answer drawn outside this section (nothing is lost when it collapses). */
  answer: boolean;
  /** The row's stable identity inside the transcript (see transcriptDisclosure). */
  disclosureKey: string;
  children: ReactNode;
}) {
  const turn = entry.turn;
  const visibleTools = turn ? turn.tools.filter((tool) => !isSilentTool(tool.name)) : [];
  const hasWork = Boolean(turn && (visibleTools.length > 0 || turn.thinking));
  const { open, touched, update } = useDisclosure(disclosureKey, streaming);
  const sectionRef = useRef<HTMLDetailsElement | null>(null);
  // The state the DOM was last rendered with. A `toggle` that reproduces it is
  // the echo of our own write, not the user's click (see applySectionToggle).
  const renderedOpen = useRef(open);
  renderedOpen.current = open;
  const [now, setNow] = useState(() => Date.now());

  // The tick only runs while a live turn is collapsed-irrelevant (streaming):
  // one second of interval for at most the last turn, instead of one per card.
  useEffect(() => {
    if (!streaming) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [streaming]);

  // While streaming the section follows the answer row: it collapses as soon
  // as the trailing text starts streaming below it, so the end of the turn
  // does not shrink the section under the answer already being read. A tool
  // call turns that text into narration (it moves back inside the section) and
  // the section reopens. Rules: `./turnWork.ts`.
  useEffect(() => {
    if (!streaming) return;
    const next = openWhileStreaming({ open, touched }, answer);
    if (next !== open) update(next, touched);
  }, [streaming, answer, open, touched, update]);

  // The section opens and collapses inside the live unit (a tool call turns
  // the trailing text into narration, the next answer text collapses it
  // again). The reader's viewport sits inside that same unit, so the
  // transcript's unit observer — which pays a change only when the whole unit
  // was above the viewport — leaves it alone; without paying it here every
  // collapse dragged the text below the section up by its height (the "wheel
  // down and the page springs back" report).
  useEffect(() => {
    const section = sectionRef.current;
    const scroller = section?.closest(SCROLL_ROOT);
    if (!section || !(scroller instanceof HTMLElement)) return;
    return holdViewOverBlock(scroller, section);
  }, [hasWork]);

  // Streaming → done edge: collapse once (ZCode's assistantHistoryDefaultOpen
  // flip), except where openWhenSettled keeps the work on screen.
  useEffect(() => {
    if (streaming || !turn) return;
    const next = openWhenSettled({ open, touched }, turn);
    if (next !== open) update(next, touched);
  }, [streaming, turn, open, touched, update]);

  if (!turn || !hasWork) return <>{children}</>;
  const liveMs = streaming && turn.startedAt != null ? now - turn.startedAt : (turn.turnMs ?? null);
  // The header carries the turn's statistics (ZCode's summary group): what the
  // work amounted to, readable without opening anything. A turn that only
  // thought keeps the duration alone.
  const stats = workStats(visibleTools);
  const statsText = visibleTools.length > 0 ? workStatsLabel(stats, !streaming) : "";
  return (
    <details
      ref={sectionRef}
      className={`agent-turn-work${streaming ? " is-streaming" : ""}`}
      open={open}
      onToggle={(e) => {
        const next = (e.target as HTMLDetailsElement).open;
        const applied = applySectionToggle(
          { open, touched },
          {
            own: e.target === e.currentTarget,
            next,
            rendered: renderedOpen.current,
          },
        );
        if (applied.open !== open || applied.touched !== touched) {
          update(applied.open, applied.touched);
        }
      }}
    >
      <summary>
        {statsText && (
          <span className="agent-turn-work-icon" aria-hidden="true">
            {workIcon(stats) === "edit" ? (
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z" />
              </svg>
            ) : workIcon(stats) === "terminal" ? (
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m4 17 6-6-6-6" />
                <path d="M12 19h8" />
              </svg>
            ) : workIcon(stats) === "search" ? (
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            ) : (
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 5a3 3 0 0 0-3 3 3 3 0 0 0-1 5.8V17a3 3 0 0 0 4 2.8 3 3 0 0 0 4-2.8v-3.2A3 3 0 0 0 15 8a3 3 0 0 0-3-3Z" />
              </svg>
            )}
          </span>
        )}
        <span className={`agent-turn-work-label${streaming ? " is-running" : ""}`}>
          {statsText
            ? statsText
            : streaming
              ? "工作中"
              : turn.stopReason === "aborted"
                ? "已停止"
                : turn.error
                  ? "已出错"
                  : "已工作"}
        </span>
        {(liveMs != null || turn.turnMs != null) && (
          <span className="agent-turn-work-time">· {workDurationLabel(liveMs)}</span>
        )}
        <svg
          className="agent-tool-chevron"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m9 18 6-6-6-6" />
        </svg>
      </summary>
      <div className="agent-turn-work-body">{children}</div>
    </details>
  );
}

/**
 * The actions under a finished reply (ZCode's message footer): the clock it was
 * written at, copy, and fork from here. It appears when the reply stops
 * streaming, so a session's last reply ends on a readable footer; the fork
 * handle exists only where the transcript allows forking (a subagent's own
 * timeline has no sessions to fork).
 */
export function EntryFooter({
  at,
  text,
  forkable,
  onFork,
}: {
  at: number;
  text: string;
  forkable: boolean;
  onFork: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const mountedRef = useRef(true);
  const resetRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetRef.current !== null) window.clearTimeout(resetRef.current);
    };
  }, []);
  const copy = () => {
    void writeClipboardText(text).then((ok) => {
      // The reply may have been scrolled out and unmounted while the clipboard
      // plugin was writing: its result must not touch the dead row.
      if (!mountedRef.current) return;
      setCopyState(ok ? "copied" : "failed");
      if (resetRef.current !== null) window.clearTimeout(resetRef.current);
      resetRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopyState("idle");
      }, 1500);
    });
  };
  return (
    <div className="agent-msg-actions">
      <span className="agent-msg-time">{formatSessionTime(at)}</span>
      <button
        type="button"
        className="agent-msg-action"
        title={copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"}
        aria-label={
          copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"
        }
        onClick={copy}
      >
        {copyState === "copied" ? (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m5 12 5 5 9-9" />
          </svg>
        ) : copyState === "failed" ? (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        ) : (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15V6a2 2 0 0 1 2-2h9" />
          </svg>
        )}
      </button>
      {forkable && (
        <button
          type="button"
          className="agent-msg-action"
          title="基于这条消息开启辅助会话"
          aria-label="基于这条消息开启辅助会话"
          onClick={onFork}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 3v12" />
            <circle cx="18" cy="6" r="3" />
            <circle cx="6" cy="18" r="3" />
            <path d="M18 9a9 9 0 0 1-9 9" />
          </svg>
        </button>
      )}
    </div>
  );
}

/**
 * One entry row; `streaming` marks the live assistant reply (the work section
 * ticks and stays open).
 *
 * Memoized: the panel re-renders on every composer keystroke and on every
 * agent/content swap, and re-walking the whole transcript there (markdown
 * parse, KaTeX, image rows) is wasted work — only the row whose entry changed
 * has anything new to draw. `onFork` therefore takes the index instead of a
 * freshly built closure, so its identity stays put.
 */
export const EntryRow = memo(function EntryRow({
  entry,
  index,
  rowKey,
  streaming,
  forkable,
  actions,
  onFork,
  editable,
  editing,
  onEdit,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  entry: ChatEntry;
  index: number;
  /** The row's stable identity (conversation + absolute index), for disclosure state. */
  rowKey: string;
  streaming: boolean;
  forkable: boolean;
  /** Draw the end-of-reply footer (the main transcript; a subagent preview stays compact). */
  actions: boolean;
  onFork: (index: number) => void;
  /** This is the last user message: it can be rewritten and resent. */
  editable: boolean;
  /** This message is loaded in the composer right now. */
  editing: boolean;
  onEdit: (index: number) => void;
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
}) {
  const turn = entry.turn;
  // The turn's trailing text is the answer and is drawn outside the work
  // section; everything before it is the process and keeps its stream order
  // inside. A turn that ends on work has no answer row at all (its prose stays
  // where it was written).
  const answer = turn ? answerStepIndex(turn) : -1;
  const processSteps = turn ? (answer >= 0 ? turn.steps.slice(0, answer) : turn.steps) : [];
  const answerText = !turn ? entry.text : finalText(turn);
  // The turn's sources, numbered by the full turn text so process prose and
  // the answer cite the same numbers; the answer lists only those it cites.
  const turnText = turn?.text;
  const turnTools = turn?.tools;
  const citations = useMemo(
    () =>
      turnText !== undefined && turnTools
        ? turnCitations(
            turnText,
            turnTools.map((tool) => tool.output),
          )
        : [],
    [turnText, turnTools],
  );
  return (
    <div
      className={`agent-msg-row${entry.role === "user" ? " is-user" : ""}${entry.role === "compact" ? " is-compact" : ""}`}
    >
      {entry.role === "compact" ? (
        <CompactRow entry={entry} />
      ) : entry.role === "notice" ? (
        <div className="agent-notice">{entry.text}</div>
      ) : entry.role === "user" ? (
        <div className="agent-msg agent-msg-user">
          {entry.images && entry.images.length > 0 && (
            <div className="agent-msg-images">
              {entry.images.map((img, j) => (
                <SettlingImage
                  key={j}
                  src={`data:${img.mediaType};base64,${img.data}`}
                  alt="随消息发送的图片"
                />
              ))}
            </div>
          )}
          {entry.text}
        </div>
      ) : (
        <div className="agent-msg agent-msg-assistant">
          <TurnWork
            entry={entry}
            streaming={streaming}
            answer={answerText !== ""}
            disclosureKey={`${rowKey}:work`}
          >
            {turn && (
              <TurnSteps
                turn={turn}
                steps={processSteps}
                streaming={streaming}
                rowKey={rowKey}
                citations={citations}
                agents={agents}
                onOpenAgent={onOpenAgent}
                onStopAgent={onStopAgent}
              />
            )}
            {turn?.error && <div className="agent-error">{turn.error}</div>}
          </TurnWork>
          {/* The answer row: the turn's trailing text. A turn that ends on
              tools has no such row — its prose stays inside the section, in
              position (an empty container would render as a blank bubble, so
              nothing is drawn when there is no text). */}
          {answerText && <AssistantText text={answerText} citations={citations} showSources />}
          {actions && !streaming && entry.text.trim() !== "" && (
            <EntryFooter
              at={entry.at}
              text={answerText || entry.text}
              forkable={forkable}
              onFork={() => onFork(index)}
            />
          )}
        </div>
      )}
      {forkable && entry.role === "user" && (
        <button
          className="agent-fork"
          title="基于这条消息开启辅助会话"
          onClick={() => onFork(index)}
        >
          ⤷
        </button>
      )}
      {/* The message is loaded in the composer: say so here, where the user
          looks for it — the bubble itself stays as it was (ZCode's composer
          edit mode). The label is short because a long bubble reaches far
          into this corner; the full sentence is the tooltip. */}
      {editing && entry.role === "user" && (
        <span className="agent-edit-hint" title="这条消息正在下方输入框里编辑">
          ✎ 编辑中
        </span>
      )}
      {editable && !editing && entry.role === "user" && (
        <button className="agent-edit" title="编辑并重新发送这条消息" onClick={() => onEdit(index)}>
          ✎
        </button>
      )}
    </div>
  );
});
