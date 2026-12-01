import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { type ChatEntry } from "./model";
import { type AgentCards } from "./agentCards";
import { type SubagentRun } from "./subagents";
import {
  EARLIER_STEP,
  alignWindowStart,
  earlierWindowStart,
  transcriptWindowStart,
} from "./transcriptWindow";
import { EntryRow } from "./transcriptTurn";
import { NO_EDIT } from "./transcriptTools";

export { AgentWelcome } from "./transcriptCards";

/**
 * The scrolling conversation body: the welcome state when there is nothing
 * yet, otherwise the entries. Only the last assistant entry can be the live
 * one (the panel's `busy` session and this entry being last).
 *
 * A restored history opens on its newest entries and older ones load on
 * demand: mounting hundreds of rows for messages the viewport never shows is
 * the measured cost of opening a long session (67-row real history: ~140 ms
 * to first row, scaling ~2 ms per row), and the reader's place is the tail.
 */
export function AgentTranscript({
  conversationKey = "default",
  scrollRef,
  entries,
  busy,
  reading = false,
  settling = false,
  welcome,
  onFork,
  editTarget = null,
  editingIndex = null,
  onEdit,
  allowFork = true,
  actions = true,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  /** Which conversation the window state belongs to (one entry per key). */
  conversationKey?: string;
  scrollRef: Ref<HTMLDivElement>;
  entries: ChatEntry[];
  busy: boolean;
  /** The record is being read from disk: an empty list means "loading", not "new session". */
  reading?: boolean;
  /**
   * The rows are mounted but their heights are not final yet (a restored
   * transcript whose diagrams are still rendering). They are drawn hidden
   * behind the loading line: showing them means following a bottom that keeps
   * moving, which reads as the panel scrolling by itself.
   */
  settling?: boolean;
  welcome: ReactNode;
  onFork: (index: number) => void;
  /**
   * The index of the last user message when it may be edited and resent
   * (null: the conversation has none, or the session cannot take one — a
   * subagent's timeline, a session that is not up yet).
   */
  editTarget?: number | null;
  /** The message loaded in the composer right now (its row says so instead of offering the handle again). */
  editingIndex?: number | null;
  onEdit?: (index: number) => void;
  /** A subagent's transcript is read-only: no fork handles (its session is not the app's to fork). */
  allowFork?: boolean;
  /** Draw the end-of-reply footer (clock / copy / fork); off for compact previews. */
  actions?: boolean;
  /** The live subagent cards, keyed by the `Agent` tool call that launched them. */
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
}) {
  // `null` means "not scrolled back by hand": the window follows the tail, so
  // a streamed reply grows in place without a first full mount. The map keeps
  // one entry per conversation, so switching away and back restores the window
  // the reader had — without remounting the component (a keyed remount here
  // leaked the previous subtree's DOM in development).
  const [windows, setWindows] = useState<Record<string, number | null>>({});
  // The scrollHeight captured before "load earlier" prepends rows: the layout
  // effect below raises scrollTop by the height they added, so the row the
  // reader was looking at does not jump when older messages mount above it.
  const anchorRef = useRef<number | null>(null);
  const scrollerOf = (ref: Ref<HTMLDivElement>): HTMLDivElement | null =>
    typeof ref === "object" && ref !== null ? ref.current : null;
  // A window opens on a turn boundary: the first row is the user message the
  // visible reply answers, never a lone assistant half-turn.
  const from = alignWindowStart(
    entries,
    transcriptWindowStart(entries.length, windows[conversationKey] ?? null),
  );
  useLayoutEffect(() => {
    const scroller = scrollerOf(scrollRef);
    const before = anchorRef.current;
    if (!scroller || before === null) return;
    anchorRef.current = null;
    scroller.scrollTop += scroller.scrollHeight - before;
  }, [scrollRef, from]);
  const shown = from > 0 ? entries.slice(from) : entries;
  // The shade lives in a sibling overlay, not inside the scroller: an absolute
  // child of a scroll container would scroll away with the content. It is the
  // same "already read" veil as the PDF pane (.pdf-read-shade), fixed to the
  // top half of the visible column.
  return (
    <div className="agent-transcript-wrap" data-settling={settling ? "" : undefined}>
      <div className="agent-scroll" ref={scrollRef}>
        {entries.length === 0 ? (
          reading ? (
            <p className="agent-reading">正在读取会话…</p>
          ) : (
            welcome
          )
        ) : (
          from > 0 && (
            <button
              type="button"
              className="agent-earlier"
              onClick={() => {
                anchorRef.current = scrollerOf(scrollRef)?.scrollHeight ?? null;
                setWindows((current) => ({
                  ...current,
                  [conversationKey]: earlierWindowStart(from),
                }));
              }}
            >
              加载更早的 {Math.min(from, EARLIER_STEP)} 条消息
            </button>
          )
        )}
        {entries.length > 0 &&
          shown.map((entry, i) => {
            const index = from + i;
            return (
              <EntryRow
                key={index}
                entry={entry}
                index={index}
                streaming={index === entries.length - 1 && busy && entry.role === "assistant"}
                forkable={allowFork && !busy}
                actions={actions}
                onFork={onFork}
                editable={editTarget === index}
                editing={editingIndex === index}
                onEdit={onEdit ?? NO_EDIT}
                agents={agents}
                onOpenAgent={onOpenAgent}
                onStopAgent={onStopAgent}
              />
            );
          })}
      </div>
      {settling && <p className="agent-reading agent-settling">正在读取会话…</p>}
      <div className="agent-read-guide" aria-hidden="true">
        <div className="agent-read-shade" />
      </div>
    </div>
  );
}
