import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { workIcon, workStats, workStatsLabel } from "./turnStats";
import { applySectionToggle, openWhenSettled } from "./turnWork";
import { useDisclosure } from "./transcriptDisclosure";
import { isSilentTool, workDurationLabel } from "./toolSummary";
import { formatSessionTime, type ChatEntry, type TurnStep } from "./model";
import { turnBlocks } from "./turnBlocks";
import { writeClipboardText } from "@/lib/clipboard";
import { type AgentCards } from "./agentCards";
import { type SubagentRun } from "./subagents";
import { AssistantText, SettlingImage, TextStep, TurnSteps } from "./transcriptCards";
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
 * The collapsible around a turn's work run (ZCode's
 * ConversationWorkSegmentFlow): thinking and tool cards in stream order.
 * Assistant text is never inside: every text stretch is drawn as its own
 * message between the work runs, so a reply cannot be swallowed by the fold
 * when the model continues after it. While this block is the live tail of a
 * streaming turn it is open ("工作中", ticking); once a later row starts or the
 * turn ends, it auto-collapses to its statistics summary unless the user
 * toggled the section by hand — their choice wins, the same rule as
 * ThinkingBlock. A turn that failed or that the user stopped stays open to
 * show why. The rules live in `./turnWork.ts`; this component only feeds them
 * the DOM events.
 */
export function TurnWork({
  entry,
  streaming,
  steps,
  showTime = true,
  disclosureKey,
  children,
}: {
  entry: ChatEntry;
  /** This work run is the live tail of the turn (no later row has started). */
  streaming: boolean;
  /** The work rows of this run (thinking and tool steps, in stream order). */
  steps: TurnStep[];
  /** Show the turn's clock on the summary (only a turn with one work run owns it). */
  showTime?: boolean;
  /** The row's stable identity inside the transcript (see transcriptDisclosure). */
  disclosureKey: string;
  children: ReactNode;
}) {
  const turn = entry.turn;
  const toolIds = new Set(steps.flatMap((step) => (step.kind === "tool" ? [step.id] : [])));
  const visibleTools = turn
    ? turn.tools.filter((tool) => toolIds.has(tool.id) && !isSilentTool(tool.name))
    : [];
  const hasThinking = steps.some((step) => step.kind === "thinking");
  const hasWork = Boolean(turn && (visibleTools.length > 0 || hasThinking));
  const { open, touched, update } = useDisclosure(disclosureKey, streaming);
  const sectionRef = useRef<HTMLDetailsElement | null>(null);
  // The state the DOM was last rendered with. A `toggle` that reproduces it is
  // the echo of our own write, not the user's click (see applySectionToggle).
  const renderedOpen = useRef(open);
  renderedOpen.current = open;
  const [now, setNow] = useState(() => Date.now());

  // The tick only runs while this run is the live tail of the turn: one
  // second of interval for at most the last run, instead of one per card.
  useEffect(() => {
    if (!streaming || !showTime) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [streaming, showTime]);

  // A run collapses as soon as a later row starts after it (here `streaming`
  // flips when a text row or the next work run exists), so the text being read
  // below never gets pulled up at the end of the turn. The reader's viewport
  // sits inside the live unit; the transcript's unit observer — which pays a
  // change only when the whole unit was above the viewport — leaves it alone,
  // so paying here keeps the view over the text below (the "wheel down and
  // the page springs back" report).
  useEffect(() => {
    const section = sectionRef.current;
    const scroller = section?.closest(SCROLL_ROOT);
    if (!section || !(scroller instanceof HTMLElement)) return;
    return holdViewOverBlock(scroller, section);
  }, [hasWork]);

  // The live tail is done (streaming edge or a later row started): collapse
  // once (ZCode's assistantHistoryDefaultOpen flip), except where
  // openWhenSettled keeps the work on screen.
  useEffect(() => {
    if (streaming || !turn) return;
    const next = openWhenSettled({ open, touched }, turn);
    if (next !== open) update(next, touched);
  }, [streaming, turn, open, touched, update]);

  if (!turn || !hasWork) return <>{children}</>;
  const liveMs =
    showTime && turn
      ? streaming && turn.startedAt != null
        ? now - turn.startedAt
        : (turn.turnMs ?? null)
      : null;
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
      {/* The rows are built only while open: a restored transcript's work
          runs hold hundreds of thinking and tool summaries, and a collapsed
          fold is a single summary line. Keeping them mounted was most of the
          transcript's DOM (1,686 <details> on 2026-12-27) and every row below
          the fold paid for it in layout. */}
      {open && <div className="agent-turn-work-body">{children}</div>}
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
  hlEntry,
  rowKey,
  blockStart,
  blockEnd,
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
  /** The entry's index among the stored messages; the highlight anchors of its prose point at it. */
  hlEntry?: number;
  /** The row's stable identity (conversation + absolute index), for disclosure state. */
  rowKey: string;
  /**
   * The [blockStart, blockEnd) slice of the entry's turn blocks this unit
   * renders (see `transcriptUnits`): a long turn is split across consecutive
   * virtual units so no mounted unit holds an unbounded subtree. Omitted = the
   * whole entry; `blockEnd` omitted = through the end of the turn (a growing
   * streaming tail).
   */
  blockStart?: number;
  blockEnd?: number;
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
  // Visibility is decided by kind, never by position: every text row stays
  // visible as a message and only work rows (thinking and tool cards) fold,
  // in runs between text rows. A reply the model continued after (a
  // housekeeping tool call, the todo gate, a Stop hook) therefore keeps its
  // prose on screen instead of being reclassified as narration. Derived on
  // every render: `Turn` is a mutable streaming draft (the panel mutates its
  // steps in place and republishes the entry), so memoizing on the turn's
  // identity freezes the view at the first delta.
  const blocks = turn ? turnBlocks(turn) : [];
  // The turn's clock appears once, on its last work run: the live tail while
  // working, the settled summary afterwards. Sliced units compare against the
  // whole turn, not their own slice.
  const firstBlock = blockStart ?? 0;
  const lastBlock = blockEnd === undefined ? blocks.length : Math.min(blockEnd, blocks.length);
  const slice = blocks.slice(firstBlock, lastBlock);
  const lastWorkBlock = blocks.map((block) => block.kind).lastIndexOf("work");
  const lastTextBlock = blocks.map((block) => block.kind).lastIndexOf("text");
  // The row's closing bits (error, footer) belong to its tail unit only.
  const showsTail = lastBlock >= blocks.length;
  // Every text row is visible, so copy hands over all of the turn's prose: the
  // old "last text" proxy dropped a report whenever a short note followed it.
  const copyText = entry.text;
  // The turn's sources, numbered by the full turn text so every message cites
  // the same numbers; the last message lists only those it cites.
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
          {turn
            ? slice.map((block, offset) => {
                const i = firstBlock + offset;
                const live = streaming && i === blocks.length - 1;
                if (block.kind === "text") {
                  return (
                    <TextStep
                      key={`text:${i}`}
                      turn={turn}
                      start={block.start}
                      end={block.end}
                      citations={citations}
                      showSources={i === lastTextBlock}
                      hlEntry={hlEntry}
                    />
                  );
                }
                return (
                  <TurnWork
                    key={`work:${i}`}
                    entry={entry}
                    streaming={live}
                    steps={block.steps}
                    showTime={i === lastWorkBlock}
                    disclosureKey={`${rowKey}:work:${i}`}
                  >
                    <TurnSteps
                      turn={turn}
                      steps={block.steps}
                      stepOffset={block.start}
                      streaming={live}
                      rowKey={rowKey}
                      citations={citations}
                      agents={agents}
                      onOpenAgent={onOpenAgent}
                      onStopAgent={onStopAgent}
                      hlEntry={hlEntry}
                    />
                  </TurnWork>
                );
              })
            : entry.text && (
                <AssistantText
                  text={entry.text}
                  citations={citations}
                  showSources
                  hlEntry={hlEntry}
                />
              )}
          {turn?.error && showsTail && <div className="agent-error">{turn.error}</div>}
          {actions && !streaming && showsTail && entry.text.trim() !== "" && (
            <EntryFooter
              at={entry.at}
              text={copyText}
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
