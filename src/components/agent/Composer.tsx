import { useEffect, useRef, useState, type ReactNode } from "react";
import { agentApi, type ProviderQuota } from "@/lib/tauri";
import {
  cacheHitRate,
  sessionHitRate,
  contextLabel,
  contextOccupancy,
  formatPercent,
  formatTokenCount,
  formatTokensPerSecond,
  occupancyPercent,
  requestHitRate,
  speedLabel,
  type AgentUsage,
  type UsageRequest,
} from "@/study/agentUsage";
import { PERMISSION_MODES, ShieldIcon } from "./permissionModes";

export type PermissionMode = (typeof PERMISSION_MODES)[number]["id"];

/**
 * The permission selector of the composer footer: a custom button plus a
 * popover (never a native `<select>`), closed by a click outside it.
 */
export function AgentPermissionMenu({
  permissionMode,
  planActive,
  onChange,
}: {
  permissionMode: PermissionMode;
  planActive: boolean;
  onChange: (mode: PermissionMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const active = PERMISSION_MODES.find((m) => m.id === permissionMode);
  return (
    <div className="agent-mode" ref={ref}>
      <button
        className="agent-mode-btn"
        onClick={() => setOpen((v) => !v)}
        title={active?.description}
      >
        <ShieldIcon />
        {planActive ? "计划模式" : active?.label}
        <svg
          className="agent-mode-chevron"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="agent-mode-pop" role="menu">
          {PERMISSION_MODES.map((mode) => (
            <button
              key={mode.id}
              className={`agent-mode-item${mode.id === permissionMode ? " is-active" : ""}`}
              role="menuitemradio"
              aria-checked={mode.id === permissionMode}
              onClick={() => {
                onChange(mode.id);
                setOpen(false);
              }}
            >
              <span className="agent-mode-item-label">
                {mode.label}
                {mode.id === permissionMode && <span className="agent-mode-check">✓</span>}
              </span>
              <span className="agent-mode-item-desc">{mode.description}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Rough per-part context sizes reported by the backend (estimated tokens). */
interface ContextBreakdown {
  system: number;
  tools: number;
  mcpTools: number;
  messages: number;
  /** One row per advertised tool, largest first; the group totals are their sums. */
  toolCosts: { name: string; tokens: number; mcp: boolean }[];
}

/** The provider's remaining quota, shown just ahead of the context ring. */
function ProviderQuotaBadge({ quota }: { quota: ProviderQuota }) {
  const title = [
    `${quota.providerName} 剩余额度 ${formatPercent(quota.remainingPercent)}`,
    ...quota.windows.map((w) => `${w.label} ${formatPercent(w.remainingPercent)}`),
  ].join(" · ");
  return (
    <span className="agent-meta-quota" title={title}>
      {formatPercent(quota.remainingPercent)}
    </span>
  );
}

/** The circular progress ring (ZCode's ContextIcon): a track plus an arc that
 *  grows with the occupancy, rotating from 12 o'clock. */
function ContextRing({ pct }: { pct: number | null }) {
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const used = pct == null ? 0 : Math.min(100, pct) / 100;
  return (
    <svg className="agent-ctx-ring" viewBox="0 0 16 16" aria-hidden="true">
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="2"
      />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.8"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={`${circumference} ${circumference}`}
        strokeDashoffset={circumference * (1 - used)}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

/**
 * The context indicator + its card (ZCode's composer): the ring shows
 * the occupancy at a glance; clicking opens the breakdown — estimated
 * per-part sizes (the real total comes from the provider's usage), a stacked
 * bar and the cache hit rate when the provider reports cache reads.
 */
function AgentContextBadge({
  usage,
  contextLimit,
  sessionId,
  requests,
}: {
  usage: AgentUsage | null;
  contextLimit: number;
  sessionId: string | null;
  /** Every request of the session that reported usage (the per-request cache list). */
  requests: UsageRequest[];
}) {
  const [open, setOpen] = useState(false);
  const [requestsOpen, setRequestsOpen] = useState(false);
  const [breakdown, setBreakdown] = useState<ContextBreakdown | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const ref = useRef<HTMLDivElement | null>(null);
  const pct = occupancyPercent(usage, contextLimit);

  // The breakdown is estimated over the live session; fetched when the card
  // opens so it is fresh without a fetch per turn. A failure leaves it empty
  // (the card still shows the real total from the usage).
  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    void agentApi
      .contextBreakdown(sessionId)
      .then((b) => {
        if (!cancelled) setBreakdown(b);
      })
      .catch(() => {
        if (!cancelled) setBreakdown(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  // Click-to-open only: hover handlers raced with the click toggle. Dismiss on
  // an outside pointerdown or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setRequestsOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // The session's token-weighted rate is the headline; the latest request is
  // shown beside it because a cold request is worth seeing on its own.
  const rate = sessionHitRate(usage);
  const latest = cacheHitRate(usage);
  const parts: {
    key: string;
    label: string;
    value: number;
    tone: string;
    tools?: { name: string; tokens: number }[];
  }[] = breakdown
    ? [
        { key: "system", label: "系统提示词", value: breakdown.system, tone: "var(--ctx-tone-4)" },
        {
          key: "tools",
          label: "系统工具",
          value: breakdown.tools,
          tone: "var(--ctx-tone-3)",
          tools: breakdown.toolCosts.filter((t) => !t.mcp),
        },
        {
          key: "mcpTools",
          label: "MCP 工具",
          value: breakdown.mcpTools,
          tone: "var(--ctx-tone-2)",
          tools: breakdown.toolCosts.filter((t) => t.mcp),
        },
        { key: "messages", label: "消息", value: breakdown.messages, tone: "var(--ctx-tone-1)" },
      ].filter((p) => p.value > 0)
    : [];
  const partsTotal = parts.reduce((sum, p) => sum + p.value, 0);
  // The provider's total once a request reported it; before that (a restored
  // session, a panel that has not sent yet) the breakdown's own sum — the card
  // must never be an empty frame with "—/42万" over a blank bar.
  const occupancy = contextOccupancy(usage, contextLimit, partsTotal > 0 ? partsTotal : null);

  return (
    <div className="agent-ctx" ref={ref}>
      <button
        className="agent-ctx-trigger"
        title={
          usage
            ? `上下文 ${formatTokenCount(usage.input + usage.output)} / ${formatTokenCount(contextLimit)}${pct === null ? "" : ` (${formatPercent(pct)})`}`
            : "上下文占用:本轮回复后显示"
        }
        aria-expanded={open}
        onClick={() => {
          if (open) setRequestsOpen(false);
          setOpen(!open);
        }}
      >
        <ContextRing pct={pct} />
      </button>
      {open && (
        <div className="agent-ctx-pop" role="dialog" aria-label="上下文容量">
          <div className="agent-ctx-head">
            <span>上下文容量</span>
            <span
              className="agent-ctx-sum"
              title={occupancy?.estimated ? "估算值:本轮回复后由服务端返回的数据校准" : undefined}
            >
              {occupancy
                ? `${occupancy.estimated ? "≈" : ""}${formatTokenCount(occupancy.used)}`
                : "—"}
              /{contextLimit > 0 ? formatTokenCount(contextLimit) : "—"}
              {occupancy?.percent != null ? `(${formatPercent(occupancy.percent)})` : ""}
            </span>
          </div>
          <div className="agent-ctx-bar">
            {occupancy !== null &&
              parts.map((p) => (
                <span
                  key={p.label}
                  className="agent-ctx-seg"
                  style={{
                    // The segments are the composition of what is used; the
                    // whole bar's fill is the occupancy (an estimate when no
                    // request has reported one yet).
                    width: `${(p.value / partsTotal) * Math.min(100, occupancy.percent ?? 100)}%`,
                    background: p.tone,
                  }}
                />
              ))}
          </div>
          {parts.length > 0 && (
            <ul className="agent-ctx-rows">
              {parts.map((p) => {
                const tools = p.tools ?? [];
                const expandable = tools.length > 0;
                const isOpen = expandable && !!expanded[p.key];
                const cells = (
                  <>
                    <span className="agent-ctx-dot" style={{ background: p.tone }} />
                    <span className="agent-ctx-label">{p.label}</span>
                    <span className="agent-ctx-val">
                      {partsTotal > 0 ? formatPercent((p.value / partsTotal) * 100) : "—"}
                    </span>
                    {expandable && (
                      <span className="agent-ctx-chevron" aria-hidden="true">
                        {isOpen ? "▾" : "▸"}
                      </span>
                    )}
                  </>
                );
                return (
                  <li key={p.key}>
                    {expandable ? (
                      <button
                        type="button"
                        className="agent-ctx-row agent-ctx-toggle"
                        aria-expanded={isOpen}
                        onClick={() => setExpanded((prev) => ({ ...prev, [p.key]: !prev[p.key] }))}
                      >
                        {cells}
                      </button>
                    ) : (
                      <div className="agent-ctx-row">{cells}</div>
                    )}
                    {isOpen && (
                      <ul className="agent-ctx-tools">
                        {tools.map((t) => (
                          <li key={t.name}>
                            <span className="agent-ctx-tool-name" title={t.name}>
                              {t.name}
                            </span>
                            <span className="agent-ctx-val">{formatTokenCount(t.tokens)} tok</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {rate !== null && (
            <div className="agent-ctx-cache">
              <span>缓存命中率</span>
              <span className="agent-ctx-cache-val">
                <span className="agent-ctx-val">
                  {formatPercent(rate * 100)}
                  {latest !== null && (
                    <span className="agent-ctx-latest">本轮 {formatPercent(latest * 100)}</span>
                  )}
                </span>
                {requests.length > 0 && (
                  <button
                    type="button"
                    className="agent-ctx-cache-toggle"
                    aria-expanded={requestsOpen}
                    aria-label="各请求缓存命中"
                    title="各请求缓存命中"
                    onClick={() => setRequestsOpen((v) => !v)}
                  >
                    {requestsOpen ? "▾" : "▸"}
                  </button>
                )}
              </span>
            </div>
          )}
          {requestsOpen && requests.length > 0 && (
            <div className="agent-ctx-requests" role="dialog" aria-label="各请求缓存命中">
              <div className="agent-ctx-head">
                <span>各请求缓存命中</span>
                <span className="agent-ctx-sum">{requests.length} 次请求</span>
              </div>
              <ul className="agent-ctx-reqs">
                {requests
                  .slice()
                  .reverse()
                  .map((request, index) => {
                    const hit = requestHitRate(request);
                    return (
                      <li
                        key={`${request.at}-${requests.length - 1 - index}`}
                        title={`缓存命中 ${request.cacheRead} / 输入 ${request.input} tokens`}
                      >
                        <span className="agent-ctx-req-model">{request.model || "—"}</span>
                        <span className="agent-ctx-req-tokens">
                          {formatTokenCount(request.cacheRead)} tok
                        </span>
                        <span className="agent-ctx-req-rate">
                          {formatPercent(hit === null ? null : hit * 100)}
                        </span>
                      </li>
                    );
                  })}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The session footnote (ZCode's composer layout): on the left the context
 * ring + the model picker, on the right the send/stop circle. The model chip
 * belongs to the session (switching it applies immediately), so it is passed
 * in as a node the panel wires to the backend.
 */
export function AgentMeta({
  usage,
  liveSpeed,
  contextLimit,
  quota = null,
  compacting = false,
  modelControl,
  busy,
  sessionId,
  usageRequests = [],
  canSend,
  sendTitle,
  onSend,
  onStop,
}: {
  usage: AgentUsage | null;
  /** The streaming request's live estimate; the last request's measured speed takes over when it ends. */
  liveSpeed: number | null;
  contextLimit: number;
  /** The active provider's remaining quota; null when its gateway cannot report one. */
  quota?: ProviderQuota | null;
  /** A compaction is running: the footnote says so instead of showing the stale occupancy. */
  compacting?: boolean;
  modelControl?: ReactNode;
  busy: boolean;
  sessionId: string | null;
  /** Every request of the session that reported usage, in request order. */
  usageRequests?: UsageRequest[];
  canSend: boolean;
  sendTitle: string;
  onSend: () => void;
  onStop: () => void;
}) {
  // Streaming: the live estimate leads. Settled: the last request's measured
  // figure. A compaction hides both, like it hides the occupancy.
  const speed = compacting
    ? null
    : liveSpeed !== null
      ? `${formatTokensPerSecond(liveSpeed)} tok/s`
      : speedLabel(usage);
  return (
    <span className="agent-meta">
      {speed !== null && <span className="agent-meta-speed">{speed}</span>}
      {quota && <ProviderQuotaBadge quota={quota} />}
      {/* Generating replaces the ring with a spinner: the ring would read as
          "idle" while the usage is a turn behind anyway. */}
      {busy ? (
        <span className="agent-meta-spinner" aria-hidden="true" />
      ) : (
        <AgentContextBadge
          usage={usage}
          contextLimit={contextLimit}
          sessionId={sessionId}
          requests={usageRequests}
        />
      )}
      <span className={`agent-meta-ctx${compacting ? " is-compacting" : ""}`}>
        {compacting ? "正在压缩上下文…" : contextLabel(usage, contextLimit)}
      </span>
      {modelControl}
      {busy ? (
        <button className="agent-send stop" onClick={onStop} title="停止生成">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="7" y="7" width="10" height="10" rx="2" />
          </svg>
        </button>
      ) : (
        <button className="agent-send" onClick={onSend} disabled={!canSend} title={sendTitle}>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>
      )}
    </span>
  );
}
