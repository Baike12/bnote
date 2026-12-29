import { createContext, memo, useContext, useMemo, useRef } from "react";
import { CodeProjectRef } from "@/state/appStore";
import { useInvestStore } from "@/invest/store";
import { HtmlPreview } from "@/components/agent/HtmlPreview";
import { MermaidBlock } from "@/components/agent/MermaidBlock";
import { CodeBlock } from "@/components/CodeBlock";
import { splitAgentMarkdown } from "@/study/agentMarkdown";
import { citedIn, numberCitations, type CitationSource } from "@/invest/citations";
import { ThinkingBlock } from "./ThinkingBlock";
import { EditDiff } from "./EditDiff";
import { lineDiff } from "./fileDiff";
import { fileIconSrc } from "@/code/fileIcon";
import { canonicalToolName, isSilentTool, toolCanExpand, toolSummary } from "./toolSummary";
import { useDisclosure } from "./transcriptDisclosure";
import { type ToolRecord, type Turn, type TurnStep } from "./model";
import { TodoRowView } from "./TodoPanel";
import { todoFromInput } from "./todos";
import { type AgentCards } from "./agentCards";
import { type SubagentRun } from "./subagents";
import { ToolRow } from "./transcriptTools";
import { MdHighlightMarks } from "./AgentHighlights";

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
 * An image in the transcript. Its height exists only once it decodes; the
 * virtualizer measures the unit it sits in and keeps the reader's place, so
 * no separate "still settling" bookkeeping is needed here.
 */
export function SettlingImage({ src, alt }: { src: string; alt: string }) {
  return <img className="agent-msg-image" src={src} alt={alt} />;
}

/**
 * The session's working directory: relative file paths in tool calls resolve
 * against it (the project for coding, the vault otherwise), the same root the
 * backend resolves at execution. The panel sets it once per transcript; a bare
 * card (a test, a preview) leaves it null and shows the raw path.
 */
export const FileRootContext = createContext<string | null>(null);

/** A file's own icon, colored by the Material Icon Theme (see `code/fileIcon`). */
export function FileChip({ path, name }: { path: string; name: string }) {
  return (
    <span className="agent-file" title={path}>
      <span className="agent-file-head">
        <img className="agent-file-icon" src={fileIconSrc(name)} alt="" aria-hidden="true" />
        <span className="agent-file-name">{name}</span>
      </span>
      {path !== name && <span className="agent-file-path">{path}</span>}
    </span>
  );
}

/** The leading glyph of a row that is not about a file (ZCode's icon set). */
export function RowIcon({ kind }: { kind: "terminal" | "search" }) {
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
 * The call's exact arguments, folded. The special views (a diff, a command, a
 * todo list) draw the readable part; this keeps every parameter they do not
 * draw — `replace_all`, a command's `cwd`/`timeout`/`description` — one click
 * away, so no call is ever opaque.
 */
function ToolArgs({ input }: { input: unknown }) {
  const text = useMemo(() => JSON.stringify(input ?? {}, null, 2), [input]);
  return (
    <details className="agent-tool-args">
      <summary>调用参数</summary>
      <pre className="agent-tool-io">{text}</pre>
    </details>
  );
}

/**
 * One tool call, ZCode's ToolSummaryRow: a single line — category word (a
 * shimmer sweep while running, never a spinner: dozens of cards update per
 * turn and rotating loaders would keep re-rendering), a file chip or the plain
 * primary text, the change's +N/−N counts, the failure word only when it
 * failed — and what the call did collapsed inside.
 *
 * What opens depends on the call: an edit or a write opens to the diff its own
 * old/new strings describe, a command to its output, a todo write to the list;
 * every other call opens to its raw arguments and result. The special views
 * carry a folded "调用参数" block as well, so parameters they do not draw
 * (`replace_all`, a command's `cwd`/`timeout`, …) stay reachable.
 *
 * The collapsed body is **not built until the card is opened**: a restored
 * transcript can hold hundreds of cards whose payloads outweigh the prose by
 * two orders of magnitude (measured: 315 KB of JSON inside 100 collapsed
 * cards, 63% of the whole transcript's DOM text). Creating those text nodes —
 * and `JSON.stringify`-ing every input — is what made opening a long history
 * stutter; the summary line is the only part the user can see.
 */
export const ToolCard = memo(function ToolCard({
  tool,
  disclosureKey,
}: {
  tool: ToolRecord;
  /** The row's stable identity; keeps the open card open across a virtualized remount. */
  disclosureKey: string;
}) {
  const running = tool.ok === undefined;
  const failed = tool.ok === false;
  const fileRoot = useContext(FileRootContext);
  const summary = toolSummary(tool.name, tool.input, running, tool.diff, tool.diffStats, fileRoot);
  const canonical = canonicalToolName(tool.name);
  const { open, update } = useDisclosure(disclosureKey, false);
  const isChange = canonical === "Edit" || canonical === "Write" || canonical === "NotebookEdit";
  const isTodo = canonical === "TodoWrite";
  const isCommand = canonical === "Bash";
  // Every named call opens to its arguments and result; a failed call uses the
  // error block below for the reason it failed.
  const expandable = failed || toolCanExpand(tool.name);
  // A todo write is a plan, not a payload: the card shows the list the call
  // wrote (the same rows as the panel) instead of a wall of JSON.
  const todos = open && isTodo ? todoFromInput(tool.input) : null;
  // The applied diff the backend sent wins over one synthesized from the
  // arguments: fuzzy matches, replace_all and overwritten files only show
  // their real change in the former. Older records fall back to the strings.
  const diff = useMemo(() => {
    if (!open || !isChange) return null;
    if (tool.diff && tool.diff.length > 0) return tool.diff;
    const input = tool.input as Record<string, unknown> | undefined;
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    if (canonical === "Write") return lineDiff("", text(input?.content));
    if (canonical === "NotebookEdit") {
      return lineDiff(text(input?.old_source), text(input?.new_source));
    }
    return lineDiff(text(input?.old_string), text(input?.new_string));
  }, [open, isChange, canonical, tool.input, tool.diff]);
  const input =
    open && !isChange && !isTodo && !isCommand ? JSON.stringify(tool.input ?? {}, null, 2) : "{}";
  // The result is shown whole, including an Agent's id trailer: the user
  // asked to see exactly what the tool returned.
  const output = tool.output;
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
        update((event.target as HTMLDetailsElement).open);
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
      {open && (
        <>
          {/* The provider's result of a failed call is the reason it failed;
              every branch below shows the call's success payload instead, so
              this block is the one place the reason is always readable. */}
          {failed && tool.output !== undefined && (
            <pre className="agent-tool-io is-error">{tool.output}</pre>
          )}
          {todos ? (
            <>
              <div className="agent-tool-todos">
                {todos.length === 0 ? (
                  <div className="agent-todos-empty">清单已清空</div>
                ) : (
                  todos.map((row, i) => <TodoRowView key={`${i}:${row.content}`} row={row} />)
                )}
              </div>
              {!failed && tool.output !== undefined && (
                <pre className="agent-tool-io">{tool.output}</pre>
              )}
            </>
          ) : isChange ? (
            <>
              {diff && diff.length > 0 && <EditDiff lines={diff} />}
              {!failed && tool.output !== undefined && (
                <pre className="agent-tool-io">{tool.output}</pre>
              )}
            </>
          ) : isCommand ? (
            <pre className="agent-tool-io">
              <span className="agent-tool-prompt">$ </span>
              {command}
              {!failed && tool.output !== undefined && `\n\n${tool.output}`}
            </pre>
          ) : input !== "{}" || (!failed && output !== undefined) ? (
            <pre className="agent-tool-io">
              {input !== "{}" && input}
              {input !== "{}" && !failed && output !== undefined && "\n"}
              {!failed && output !== undefined && `→ ${output}`}
            </pre>
          ) : (
            <div className="agent-tool-empty">
              {running ? "运行中,参数尚未到达" : "没有可显示的参数或结果"}
            </div>
          )}
          {(isChange || isTodo || isCommand) && <ToolArgs input={tool.input} />}
        </>
      )}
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
 * One completed thinking block: its slice is computed once, and the memo
 * bails on later deltas of the turn because start/end/seconds stay identical.
 * Without this every live delta re-sliced every block (and re-rendered its
 * summary line) across the whole turn — O(turn text) per frame.
 */
const ThinkingStep = memo(function ThinkingStep({
  turn,
  start,
  end,
  seconds,
  streaming,
  disclosureKey,
}: {
  turn: Turn;
  start: number;
  end: number;
  seconds: number | null;
  streaming: boolean;
  disclosureKey: string;
}) {
  const thinking = useMemo(() => turn.thinking.slice(start, end), [turn.thinking, start, end]);
  return (
    <ThinkingBlock
      disclosureKey={disclosureKey}
      thinking={thinking}
      streaming={streaming}
      seconds={seconds}
    />
  );
});

/** One completed prose row, memoized on its fixed range like ThinkingStep. */
export const TextStep = memo(function TextStep({
  turn,
  start,
  end,
  citations,
  showSources = false,
  hlEntry,
}: {
  turn: Turn;
  start: number;
  end: number;
  citations: readonly CitationSource[];
  /** Draw the source list under the text (the turn's last message carries it). */
  showSources?: boolean;
  /** The stored-message index this row belongs to (highlight target); absent = no highlights. */
  hlEntry?: number;
}) {
  const text = useMemo(() => turn.text.slice(start, end), [turn.text, start, end]);
  return (
    <AssistantText
      text={text}
      citations={citations}
      showSources={showSources}
      hlEntry={hlEntry}
      hlStep={start}
    />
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
export function TurnSteps({
  turn,
  steps,
  stepOffset = 0,
  streaming,
  rowKey,
  citations,
  agents,
  onOpenAgent,
  onStopAgent,
  hlEntry,
}: {
  turn: Turn;
  steps: TurnStep[];
  /** Index of the first step in `Turn.steps`; keeps thinking keys unique across blocks. */
  stepOffset?: number;
  streaming: boolean;
  /** The entry row's stable identity; scopes the rows' disclosure state. */
  rowKey: string;
  /** The turn's numbered sources, computed once per row for every text step. */
  citations: readonly CitationSource[];
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
  /** The stored-message index of the entry, for the highlight anchors of its prose. */
  hlEntry?: number;
}) {
  const tools = new Map(turn.tools.map((tool) => [tool.id, tool]));
  return (
    <>
      {steps.map((step, i) => {
        const index = stepOffset + i;
        if (step.kind === "thinking") {
          return (
            <ThinkingStep
              key={index}
              disclosureKey={`${rowKey}:think:${index}`}
              turn={turn}
              start={step.start}
              end={step.end}
              streaming={streaming && step.seconds === null}
              seconds={step.seconds}
            />
          );
        }
        if (step.kind === "text") {
          return (
            <TextStep
              key={index}
              turn={turn}
              start={step.start}
              end={step.end}
              citations={citations}
              hlEntry={hlEntry}
            />
          );
        }
        const tool = tools.get(step.id);
        if (tool && isSilentTool(tool.name)) return null;
        return tool ? (
          <ToolRow
            key={index}
            disclosureKey={`${rowKey}:tool:${tool.id}`}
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
export const AssistantText = memo(function AssistantText({
  text,
  citations,
  showSources = false,
  hlEntry,
  hlStep = 0,
}: {
  text: string;
  /** The turn's numbered sources; when present, `[eN]` ids in `text` become these numbers. */
  citations?: readonly CitationSource[];
  /** Draw the source list under the text (the final answer; process prose stays bare). */
  showSources?: boolean;
  /** The stored-message index this text belongs to; absent = the highlights are not drawn. */
  hlEntry?: number;
  /** The text step's start offset inside the turn; part of the highlight target. */
  hlStep?: number;
}) {
  // The parse (and KaTeX for every formula) is pure per text: without this it
  // re-runs for every row on every panel render — each composer keystroke, an
  // agent/content swap, a settings patch.
  const numbered = useMemo(
    () => (citations && citations.length > 0 ? numberCitations(text, citations) : text),
    [text, citations],
  );
  const blocks = useMemo(() => splitAgentMarkdown(numbered), [numbered]);
  const sources = useMemo(
    () => (showSources && citations ? citedIn(text, citations) : []),
    [showSources, text, citations],
  );
  const mdRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div
        className="agent-md"
        ref={mdRef}
        data-hl-entry={hlEntry}
        data-hl-step={hlEntry === undefined ? undefined : hlStep}
      >
        {blocks.map((block, bi) => {
          if (block.kind === "html") return <HtmlPreview key={bi} code={block.code} />;
          if (block.kind === "mermaid") return <MermaidBlock key={bi} code={block.code} />;
          if (block.kind === "code")
            return <CodeBlock key={bi} code={block.code} lang={block.lang} />;
          // The prose blocks are the highlightable text stream of the message.
          return (
            <div
              key={bi}
              className="agent-md-text"
              dangerouslySetInnerHTML={{ __html: block.html }}
            />
          );
        })}
        {hlEntry !== undefined && (
          <MdHighlightMarks entry={hlEntry} step={hlStep} containerRef={mdRef} text={numbered} />
        )}
      </div>
      {sources.length > 0 && (
        <div className="agent-citations" aria-label="数据来源">
          <div className="agent-citations-title">数据来源</div>
          <ol className="agent-citations-list">
            {sources.map((source) => (
              <li key={source.id} value={source.n}>
                {source.descriptor}
              </li>
            ))}
          </ol>
        </div>
      )}
    </>
  );
});
