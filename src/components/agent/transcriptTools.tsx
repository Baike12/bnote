import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { canonicalToolName, stripAgentTrailer, workDurationLabel } from "./toolSummary";
import { type ToolRecord } from "./model";
import { createAgentCards, type AgentCardData, type AgentCards } from "./agentCards";
import { elapsedMs, statusLabel, tokenLabel, type SubagentRun } from "./subagents";
import { ToolCard } from "./transcriptCards";
import { EntryRow } from "./transcriptTurn";
import { useDisclosure } from "./transcriptDisclosure";

/** A noop fork handler for nested rows: nothing inside a card is forkable. */
export const NO_FORK = () => {};
/** Editing is never offered on a nested row (a compact preview of a subagent). */
export const NO_EDIT = () => {};
/** Nested rows never hold subagent cards: a subagent cannot dispatch one. */
export const EMPTY_CARDS = createAgentCards();
export const NO_OPEN = () => {};
export const NO_STOP = () => {};

/** How many of the child's latest entries an expanded card previews (Zed: 8). */
export const SUBAGENT_PREVIEW_ENTRIES = 8;

/**
 * One tool row, or — when the call was an `Agent` — the subagent card that took
 * its place.
 *
 * The subscription is the point: a card is a live window into a child session
 * that streams tens of deltas per second, while the parent transcript must not
 * re-render for them. `useSyncExternalStore` hands the row the card's current
 * data and wakes it only when *that* card changed (the registry keeps one
 * reference until its run or entries move).
 */
export function ToolRow({
  tool,
  disclosureKey,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  tool: ToolRecord;
  /** The row's stable identity; keeps the open card open across a remount. */
  disclosureKey: string;
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
}) {
  if (canonicalToolName(tool.name) !== "Agent") {
    return <ToolCard tool={tool} disclosureKey={disclosureKey} />;
  }
  return (
    <AgentToolRow
      tool={tool}
      disclosureKey={disclosureKey}
      agents={agents}
      onOpenAgent={onOpenAgent}
      onStopAgent={onStopAgent}
    />
  );
}

export function AgentToolRow({
  tool,
  disclosureKey,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  tool: ToolRecord;
  disclosureKey: string;
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
}) {
  const card = useSyncExternalStore(
    agents.subscribe,
    () => agents.get(tool.id),
    () => null,
  );
  // A call with no run (queued behind the concurrency limit, or a run restored
  // from disk without its live session) keeps the plain tool row.
  if (!card) return <ToolCard tool={tool} disclosureKey={disclosureKey} />;
  return (
    <SubagentCard
      tool={tool}
      card={card}
      disclosureKey={disclosureKey}
      onOpen={() => onOpenAgent(card.run.convKey)}
      onStop={() => onStopAgent(card.run)}
    />
  );
}

/**
 * A subagent drawn where it was dispatched (Zed's subagent card): the header
 * says who is working and how long, a click opens the last few entries of its
 * own timeline inline, and 放大查看 puts that timeline in the main column.
 *
 * The header never shows the agent id — the label is the description the model
 * wrote for the task, which is what the user can recognize.
 */
export function SubagentCard({
  tool,
  card,
  disclosureKey,
  onOpen,
  onStop,
}: {
  tool: ToolRecord;
  card: AgentCardData;
  disclosureKey: string;
  onOpen: () => void;
  onStop: () => void;
}) {
  const { run, entries } = card;
  const running = run.status === "running";
  const { open, update } = useDisclosure(disclosureKey, false);
  const [now, setNow] = useState(() => Date.now());
  // One interval for the whole card, and only while it runs: a finished run's
  // duration is frozen.
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const bodyRef = useRef<HTMLDivElement>(null);
  // Follow the tail while the agent works, but never yank the view back when
  // the reader scrolled up to read an earlier row.
  const followRef = useRef(true);
  const preview =
    entries.length > SUBAGENT_PREVIEW_ENTRIES ? entries.slice(-SUBAGENT_PREVIEW_ENTRIES) : entries;
  useEffect(() => {
    const el = bodyRef.current;
    if (!open || !el || !followRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [open, entries, running]);

  const meta = [workDurationLabel(elapsedMs(run, now)), tokenLabel(run.tokens)]
    .filter(Boolean)
    .join(" · ");
  // A run that ended without any text (the report fallback: "没有产出报告…")
  // would leave the body looking empty; that message is the one thing the user
  // must see, so it is drawn as the report. Runs that did answer carry their
  // report in the entries already and are not repeated here.
  const answered = entries.some((entry) => entry.role === "assistant" && entry.text.trim() !== "");
  const report =
    !running && !answered && tool.output !== undefined ? stripAgentTrailer(tool.output).trim() : "";
  // The card re-renders on every child delta and on the 1s timer; serializing
  // the raw I/O is only worth doing while the block is open, and only when the
  // values it shows changed.
  const io = useMemo(
    () =>
      open
        ? `${JSON.stringify(tool.input ?? {}, null, 2)}${
            tool.output !== undefined ? `\n→ ${tool.output}` : ""
          }`
        : "",
    [open, tool.input, tool.output],
  );

  return (
    <div className="agent-sub" data-status={run.status}>
      <div className="agent-sub-head">
        <button
          className="agent-sub-toggle"
          aria-expanded={open}
          title={run.report ?? run.label}
          onClick={() => {
            followRef.current = true;
            update(!open);
          }}
        >
          <span className={`agent-run-dot is-${run.status}`} aria-hidden="true" />
          <span className="agent-sub-label">{run.label}</span>
          <span className="agent-sub-model">{run.model}</span>
          <span className="agent-sub-meta">
            {running ? meta || "刚刚开始" : `${statusLabel(run.status)}${meta ? ` · ${meta}` : ""}`}
          </span>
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
        </button>
        {running && (
          <button
            className="agent-run-stop"
            title="停止这个子代理"
            aria-label="停止这个子代理"
            onClick={onStop}
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" width="10" height="10">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
        )}
      </div>
      {open && (
        <>
          {/* The card shows the run, not the request: a collapsed block keeps
              the exact dispatch arguments and result reachable. */}
          <details className="agent-sub-input">
            <summary>调用参数与结果</summary>
            <pre>{io}</pre>
          </details>
          <div
            className="agent-sub-body"
            ref={bodyRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
          >
            {preview.length === 0 ? (
              <div className="agent-sub-empty">{running ? "正在准备…" : "没有可显示的过程"}</div>
            ) : (
              preview.map((entry, i) => (
                <EntryRow
                  key={entries.length - preview.length + i}
                  entry={entry}
                  index={i}
                  rowKey={`${disclosureKey}:preview:${entries.length - preview.length + i}`}
                  streaming={running && i === preview.length - 1 && entry.role === "assistant"}
                  forkable={false}
                  actions={false}
                  onFork={NO_FORK}
                  editable={false}
                  editing={false}
                  onEdit={NO_EDIT}
                  agents={EMPTY_CARDS}
                  onOpenAgent={NO_OPEN}
                  onStopAgent={NO_STOP}
                />
              ))
            )}
            {report !== "" && <pre className="agent-sub-report">{report}</pre>}
          </div>
          <button className="agent-sub-max" title="放大查看这个子代理的完整过程" onClick={onOpen}>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
            </svg>
            放大查看
          </button>
        </>
      )}
    </div>
  );
}
