import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import type { CodeProjectRef } from "@/state/appStore";
import { useInvestStore } from "@/invest/store";
import { HtmlPreview } from "@/components/agent/HtmlPreview";
import { MermaidBlock } from "@/components/agent/MermaidBlock";
import { CodeBlock } from "@/components/CodeBlock";
import { splitAgentMarkdown } from "@/study/agentMarkdown";
import { ThinkingBlock } from "./ThinkingBlock";
import { EditDiff } from "./EditDiff";
import { lineDiff } from "./fileDiff";
import { fileIconSrc } from "@/code/fileIcon";
import { workIcon, workStats, workStatsLabel } from "./turnStats";
import { beginPendingContent } from "./pendingContent";
import {
  applySectionToggle,
  openWhenSettled,
  openWhileStreaming,
  type WorkSection,
} from "./turnWork";
import {
  canonicalToolName,
  stripAgentTrailer,
  toolSummary,
  workDurationLabel,
} from "./toolSummary";
import {
  answerStepIndex,
  finalText,
  formatSessionTime,
  type ChatEntry,
  type ToolRecord,
  type Turn,
  type TurnStep,
} from "./model";
import { writeClipboardText } from "@/lib/clipboard";
import { TodoRowView } from "./TodoPanel";
import { todoFromInput } from "./todos";
import { createAgentCards, type AgentCardData, type AgentCards } from "./agentCards";
import { elapsedMs, statusLabel, tokenLabel, type SubagentRun } from "./subagents";
import {
  EARLIER_STEP,
  alignWindowStart,
  earlierWindowStart,
  transcriptWindowStart,
} from "./transcriptWindow";

/** The empty state: what this session is for, by mode. */
export function AgentWelcome({
  mode,
  creativeMode,
  codeProject,
}: {
  mode: "notes" | "study" | "code" | "projects" | "invest";
  creativeMode: boolean;
  codeProject: CodeProjectRef | null;
}) {
  // H6: the welcome names the instrument the panel is bound to (the blind
  // test could not tell which scope the agent was discussing). Read-only
  // subscription — the store owns the selection.
  const investInstrument = useInvestStore((s) => {
    if (!s.selectedScope?.startsWith("stock:")) return null;
    const code = s.selectedScope.slice("stock:".length);
    return s.instruments.find((i) => i.code === code) ?? null;
  });
  return (
    <div className="agent-welcome">
      <div className="agent-welcome-icon" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
        </svg>
      </div>
      <p className="agent-welcome-title">
        {mode === "code"
          ? codeProject
            ? "编码模式:我直接读写当前代码仓库并运行命令"
            : "先在中栏打开一个代码项目"
          : mode === "invest"
            ? `问我${investInstrument ? `${investInstrument.name} ${investInstrument.code}` : "当前标的"}的走势判断与风险`
            : creativeMode
              ? "创作模式:生成 HTML 会在中栏实时预览"
              : "问我关于当前 PDF / 网页的问题"}
      </p>
      <p className="agent-hint">
        {mode === "code"
          ? codeProject
            ? "输入 / 调用命令与技能、@ 引用项目文件;悬停消息点「⤷」可分叉"
            : "项目目录就是我的工作区,会话记录存放在 ~/.bnote"
          : mode === "invest"
            ? "我读到当前标的的分析笔记与它的 Skill;悬停消息点「⤷」可分叉"
            : creativeMode
              ? "输入 / 调用技能、@ 引用仓库文件;满意后点中栏的「发布」推到 bblog"
              : "悬停任意消息点「⤷」,可以从那里分叉一条辅助会话"}
      </p>
    </div>
  );
}

/**
 * An image whose height exists only once it decodes. While it decodes it counts
 * as pending content, so a restored transcript is not unveiled on a layout the
 * image is about to grow (see `pendingContent`).
 */
function SettlingImage({ src, alt }: { src: string; alt: string }) {
  const [loaded, setLoaded] = useState(false);
  const ref = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    if (loaded) return;
    const release = beginPendingContent();
    // A data URI already decoded before this effect ran never fires onLoad.
    if (ref.current?.complete) setLoaded(true);
    return release;
  }, [loaded]);
  return (
    <img
      ref={ref}
      className="agent-msg-image"
      src={src}
      alt={alt}
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(true)}
    />
  );
}

/** A file's own icon, colored by the Material Icon Theme (see `code/fileIcon`). */
function FileChip({ path, name }: { path: string; name: string }) {
  return (
    <span className="agent-file" title={path}>
      <img className="agent-file-icon" src={fileIconSrc(name)} alt="" aria-hidden="true" />
      <span className="agent-file-name">{name}</span>
    </span>
  );
}

/** The leading glyph of a row that is not about a file (ZCode's icon set). */
function RowIcon({ kind }: { kind: "terminal" | "search" }) {
  return (
    <svg
      className="agent-tool-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "terminal" ? (
        <>
          <path d="m4 17 6-6-6-6" />
          <path d="M12 19h8" />
        </>
      ) : (
        <>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </>
      )}
    </svg>
  );
}

/**
 * One tool call, ZCode's ToolSummaryRow: a single line — category word (a
 * shimmer sweep while running, never a spinner: dozens of cards update per
 * turn and rotating loaders would keep re-rendering), a file chip or the plain
 * primary text, the change's +N/−N counts, the failure word only when it
 * failed — and what the call did collapsed inside.
 *
 * What opens depends on the call, as in ZCode: an edit or a write opens to the
 * diff its own old/new strings describe, a command to its output, a todo write
 * to the list; a read has nothing the row does not already say, so it has no
 * expander at all.
 *
 * The collapsed body is **not built until the card is opened**: a restored
 * transcript can hold hundreds of cards whose payloads outweigh the prose by
 * two orders of magnitude (measured: 315 KB of JSON inside 100 collapsed
 * cards, 63% of the whole transcript's DOM text). Creating those text nodes —
 * and `JSON.stringify`-ing every input — is what made opening a long history
 * stutter; the summary line is the only part the user can see.
 */
const ToolCard = memo(function ToolCard({ tool }: { tool: ToolRecord }) {
  const running = tool.ok === undefined;
  const summary = toolSummary(tool.name, tool.input, running);
  const canonical = canonicalToolName(tool.name);
  const [open, setOpen] = useState(false);
  const isChange = canonical === "Edit" || canonical === "Write" || canonical === "NotebookEdit";
  const isTodo = canonical === "TodoWrite";
  const isCommand = canonical === "Bash";
  // A read says everything in its row; only a result that carries images (a
  // rendered preview) has anything left to open.
  const expandable = isChange || isTodo || isCommand || (tool.images?.length ?? 0) > 0;
  // A todo write is a plan, not a payload: the card shows the list the call
  // wrote (the same rows as the panel) instead of a wall of JSON.
  const todos = open && isTodo ? todoFromInput(tool.input) : null;
  // The diff of an edit/write, built only while the card is open.
  const diff = useMemo(() => {
    if (!open || !isChange) return null;
    const input = tool.input as Record<string, unknown> | undefined;
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    if (canonical === "Write") return lineDiff("", text(input?.content));
    if (canonical === "NotebookEdit") {
      return lineDiff(text(input?.old_source), text(input?.new_source));
    }
    return lineDiff(text(input?.old_string), text(input?.new_string));
  }, [open, isChange, canonical, tool.input]);
  const input =
    open && !isChange && !isTodo && !isCommand ? JSON.stringify(tool.input ?? {}, null, 2) : "{}";
  // An Agent's output is model-addressed (it carries the agent id for a later
  // SendMessage); the card is read by the user, so the id line is dropped.
  const output =
    open && tool.output !== undefined && canonical === "Agent"
      ? stripAgentTrailer(tool.output)
      : tool.output;
  const command = isCommand
    ? String((tool.input as Record<string, unknown> | undefined)?.command ?? "")
    : "";
  return (
    <details
      className={`agent-tool${expandable ? "" : " is-plain"}`}
      data-status={running ? "running" : tool.ok === false ? "fail" : "ok"}
      open={expandable && open}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        if (!expandable) return;
        setOpen((event.target as HTMLDetailsElement).open);
      }}
    >
      <summary>
        <span className={`agent-tool-kind${running ? " is-running" : ""}`}>{summary.kind}</span>
        {summary.file ? (
          <FileChip path={summary.primary} name={summary.file} />
        ) : canonical === "Bash" ? (
          <RowIcon kind="terminal" />
        ) : canonical === "Glob" || canonical === "Grep" ? (
          <RowIcon kind="search" />
        ) : null}
        {!summary.file && summary.primary && (
          <span className="agent-tool-primary">{summary.primary}</span>
        )}
        {summary.diff && (
          <span className="agent-tool-diff">
            {summary.diff.added > 0 && <span className="is-added">+{summary.diff.added}</span>}
            {summary.diff.removed > 0 && (
              <span className="is-removed">−{summary.diff.removed}</span>
            )}
          </span>
        )}
        {tool.ok === false && <span className="agent-tool-fail">失败</span>}
        {expandable && (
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
        )}
      </summary>
      {open &&
        (todos ? (
          <div className="agent-tool-todos">
            {todos.length === 0 ? (
              <div className="agent-todos-empty">清单已清空</div>
            ) : (
              todos.map((row, i) => <TodoRowView key={`${i}:${row.content}`} row={row} />)
            )}
          </div>
        ) : isChange ? (
          diff && diff.length > 0 ? (
            <EditDiff lines={diff} />
          ) : (
            tool.output !== undefined && <pre className="agent-tool-io">{tool.output}</pre>
          )
        ) : isCommand ? (
          <pre className="agent-tool-io">
            <span className="agent-tool-prompt">$ </span>
            {command}
            {tool.output !== undefined && `\n\n${tool.output}`}
          </pre>
        ) : (
          <pre className="agent-tool-io">
            {input !== "{}" && input}
            {input !== "{}" && output !== undefined && "\n"}
            {output !== undefined && `→ ${output}`}
          </pre>
        ))}
      {open && tool.images && tool.images.length > 0 && (
        <div className="agent-msg-images">
          {tool.images.map((img, j) => (
            <SettlingImage
              key={j}
              src={`data:${img.mediaType};base64,${img.data}`}
              alt="工具返回的截图"
            />
          ))}
        </div>
      )}
    </details>
  );
});

/**
 * The work rows in the order the provider streamed them: each thinking block
 * and each piece of assistant prose sits between the tool calls that ran
 * before and after it, so the section reads like the turn actually went
 * (thinking → text → tools → thinking → …) instead of one thought pinned above
 * every tool row. The open block — the last thinking row, still without a
 * duration — is the only one drawn as streaming.
 */
function TurnSteps({
  turn,
  steps,
  streaming,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  turn: Turn;
  steps: TurnStep[];
  streaming: boolean;
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
}) {
  const tools = new Map(turn.tools.map((tool) => [tool.id, tool]));
  return (
    <>
      {steps.map((step, i) => {
        if (step.kind === "thinking") {
          return (
            <ThinkingBlock
              key={i}
              thinking={turn.thinking.slice(step.start, step.end)}
              streaming={streaming && step.seconds === null}
              seconds={step.seconds}
            />
          );
        }
        if (step.kind === "text") {
          return <AssistantText key={i} text={turn.text.slice(step.start, step.end)} />;
        }
        const tool = tools.get(step.id);
        return tool ? (
          <ToolRow
            key={i}
            tool={tool}
            agents={agents}
            onOpenAgent={onOpenAgent}
            onStopAgent={onStopAgent}
          />
        ) : null;
      })}
    </>
  );
}

/** One assistant prose row: the same renderer as a reply body, wherever it sits in the turn. */
const AssistantText = memo(function AssistantText({ text }: { text: string }) {
  // The parse (and KaTeX for every formula) is pure per text: without this it
  // re-runs for every row on every panel render — each composer keystroke, an
  // agent/content swap, a settings patch.
  const blocks = useMemo(() => splitAgentMarkdown(text), [text]);
  return (
    <div className="agent-md">
      {blocks.map((block, bi) => {
        if (block.kind === "html") return <HtmlPreview key={bi} code={block.code} />;
        if (block.kind === "mermaid") return <MermaidBlock key={bi} code={block.code} />;
        if (block.kind === "code")
          return <CodeBlock key={bi} code={block.code} lang={block.lang} />;
        return <div key={bi} dangerouslySetInnerHTML={{ __html: block.html }} />;
      })}
    </div>
  );
});

/**
 * The collapsible around a turn's working process (ZCode's
 * ConversationWorkSegmentFlow): thinking, prose and tool cards live inside in
 * stream order, the final markdown stays outside and is always visible. While
 * the turn streams it is open ("工作中", ticking); when the turn ends it
 * auto-collapses to "已工作 N 秒" unless the user opened it by hand — their
 * choice wins, the same rule as ThinkingBlock. A turn that failed, that the
 * user stopped, or that ends on work instead of an answer stays open: the
 * intermediate rows are all there is to read. The rules live in
 * `./turnWork.ts`; this component only feeds them the DOM events.
 */
function TurnWork({
  entry,
  streaming,
  answer,
  children,
}: {
  entry: ChatEntry;
  streaming: boolean;
  /** Whether the turn ends on an answer drawn outside this section (nothing is lost when it collapses). */
  answer: boolean;
  children: ReactNode;
}) {
  const turn = entry.turn;
  const hasWork = Boolean(turn && (turn.tools.length > 0 || turn.thinking));
  const [section, setSection] = useState<WorkSection>(() => ({
    open: streaming,
    inspected: false,
  }));
  // The state the DOM was last rendered with. A `toggle` that reproduces it is
  // the echo of our own write, not the user's click (see applySectionToggle).
  const renderedOpen = useRef(section.open);
  renderedOpen.current = section.open;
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
    setSection((current) => {
      const open = openWhileStreaming(current, answer);
      return open === current.open ? current : { ...current, open };
    });
  }, [streaming, answer]);

  // Streaming → done edge: collapse once (ZCode's assistantHistoryDefaultOpen
  // flip), except where openWhenSettled keeps the work on screen.
  useEffect(() => {
    if (streaming || !turn) return;
    setSection((current) => {
      const open = openWhenSettled(current, turn, answer);
      return open === current.open ? current : { ...current, open };
    });
  }, [streaming, turn, answer]);

  if (!turn || !hasWork) return <>{children}</>;
  const liveMs = streaming && turn.startedAt != null ? now - turn.startedAt : (turn.turnMs ?? null);
  // The header carries the turn's statistics (ZCode's summary group): what the
  // work amounted to, readable without opening anything. A turn that only
  // thought keeps the duration alone.
  const stats = workStats(turn.tools);
  const statsText = turn.tools.length > 0 ? workStatsLabel(stats, !streaming) : "";
  return (
    <details
      className={`agent-turn-work${streaming ? " is-streaming" : ""}`}
      open={section.open}
      onToggle={(e) => {
        const next = (e.target as HTMLDetailsElement).open;
        setSection((current) =>
          applySectionToggle(current, {
            own: e.target === e.currentTarget,
            next,
            rendered: renderedOpen.current,
          }),
        );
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
function EntryFooter({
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
const EntryRow = memo(function EntryRow({
  entry,
  index,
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
  return (
    <div className={`agent-msg-row${entry.role === "user" ? " is-user" : ""}`}>
      {entry.role === "notice" ? (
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
          <TurnWork entry={entry} streaming={streaming} answer={answerText !== ""}>
            {turn && (
              <TurnSteps
                turn={turn}
                steps={processSteps}
                streaming={streaming}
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
          {answerText && <AssistantText text={answerText} />}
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

/** A noop fork handler for nested rows: nothing inside a card is forkable. */
const NO_FORK = () => {};
/** Editing is never offered on a nested row (a compact preview of a subagent). */
const NO_EDIT = () => {};
/** Nested rows never hold subagent cards: a subagent cannot dispatch one. */
const EMPTY_CARDS = createAgentCards();
const NO_OPEN = () => {};
const NO_STOP = () => {};

/** How many of the child's latest entries an expanded card previews (Zed: 8). */
const SUBAGENT_PREVIEW_ENTRIES = 8;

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
function ToolRow({
  tool,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  tool: ToolRecord;
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
}) {
  if (canonicalToolName(tool.name) !== "Agent") return <ToolCard tool={tool} />;
  return (
    <AgentToolRow tool={tool} agents={agents} onOpenAgent={onOpenAgent} onStopAgent={onStopAgent} />
  );
}

function AgentToolRow({
  tool,
  agents,
  onOpenAgent,
  onStopAgent,
}: {
  tool: ToolRecord;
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
  if (!card) return <ToolCard tool={tool} />;
  return (
    <SubagentCard
      tool={tool}
      card={card}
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
function SubagentCard({
  tool,
  card,
  onOpen,
  onStop,
}: {
  tool: ToolRecord;
  card: AgentCardData;
  onOpen: () => void;
  onStop: () => void;
}) {
  const { run, entries } = card;
  const running = run.status === "running";
  const [open, setOpen] = useState(false);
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

  return (
    <div className="agent-sub" data-status={run.status}>
      <div className="agent-sub-head">
        <button
          className="agent-sub-toggle"
          aria-expanded={open}
          title={run.report ?? run.label}
          onClick={() => {
            followRef.current = true;
            setOpen((value) => !value);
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
