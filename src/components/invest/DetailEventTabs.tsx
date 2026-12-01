import { useEffect, useRef, useState } from "react";
import { marketOf, refreshDetail, useInvestStore } from "@/invest/store";
import { investApi } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { MARKET_TAG } from "./DetailShared";

/** F26: the manual event form — the ingest pipeline covers the wire, but a
 * user-observed event (公告、调研、传闻核实) has to be recordable by hand. */
export function EventForm({ onDone }: { onDone: () => void }) {
  const scope = useInvestStore((s) => s.selectedScope);
  const today = new Date().toLocaleDateString("sv-SE");
  const [date, setDate] = useState(today);
  const [kind, setKind] = useState("公告");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [sentiment, setSentiment] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!scope) return null;
  return (
    <div className="invest-event-form">
      <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      <input
        value={kind}
        placeholder="类型（公告/调研/传闻…）"
        onChange={(e) => setKind(e.target.value)}
      />
      <input value={title} placeholder="标题（必填）" onChange={(e) => setTitle(e.target.value)} />
      <textarea
        value={body}
        placeholder="详情（可选）"
        rows={2}
        onChange={(e) => setBody(e.target.value)}
      />
      <select value={sentiment} onChange={(e) => setSentiment(e.target.value)}>
        <option value="">情绪：中性</option>
        <option value="positive">利好</option>
        <option value="negative">利空</option>
      </select>
      {error ? <div className="invest-import-error">{error}</div> : null}
      <div className="invest-event-form-actions">
        <button onClick={onDone}>取消</button>
        <button
          className="invest-detail-refresh"
          onClick={() => {
            if (!title.trim()) {
              setError("标题不能为空");
              return;
            }
            void investApi
              .eventAdd({
                scope,
                date,
                kind: kind.trim() || "公告",
                title: title.trim(),
                body: body.trim() || undefined,
                sentiment: sentiment || undefined,
              })
              .then(onDone)
              .catch((e) => setError(String(e).replace(/^Error:\s*/, "")));
          }}
        >
          保存事件
        </button>
      </div>
    </div>
  );
}

export function EventsTab() {
  const events = useInvestStore((s) => s.events);
  const scope = useInvestStore((s) => s.selectedScope);
  const [adding, setAdding] = useState(false);
  if (events.length === 0 && !adding)
    return (
      <div className="invest-detail-empty">
        暂无事件。点上方「摄取热点」从已配置的信息源抓取，或手工补录：
        <div style={{ marginTop: 8 }}>
          <button className="invest-detail-refresh" onClick={() => setAdding(true)}>
            新增事件
          </button>
        </div>
      </div>
    );
  return (
    <div className="invest-event-list">
      {adding ? (
        <EventForm onDone={() => void refreshDetail().then(() => setAdding(false))} />
      ) : null}
      {events.length === 0 ? (
        <div className="invest-detail-empty">还没有事件记录。</div>
      ) : (
        events.map((ev) => (
          <div key={ev.id} className={`invest-event-item sentiment-${ev.sentiment ?? "neutral"}`}>
            <span className="invest-event-date">{ev.date}</span>
            <span className="invest-event-kind">{ev.kind}</span>
            <span className="invest-event-title">{ev.title}</span>
            {ev.body ? <span className="invest-event-body">{ev.body}</span> : null}
            {ev.source ? <span className="invest-event-source">{ev.source}</span> : null}
            <span className="invest-event-scope-hint">{scope}</span>
          </div>
        ))
      )}
      {!adding ? (
        <button className="invest-event-add" onClick={() => setAdding(true)}>
          + 新增事件
        </button>
      ) : null}
    </div>
  );
}

export function KnowledgeTab() {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<import("@/invest/types").InvestSearchHit[] | null>(null);
  const openSearchHit = useInvestStore((s) => s.openSearchHit);
  const knowledgeFocusTick = useInvestStore((s) => s.knowledgeFocusTick);
  const inputRef = useRef<HTMLInputElement>(null);
  // ⌘⌥P lands on this tab (the store flipped detailTabByScope); focusing the
  // box on the tick is the last leg of that journey.
  useEffect(() => {
    if (knowledgeFocusTick > 0) inputRef.current?.focus();
  }, [knowledgeFocusTick]);

  const runSearch = () => {
    const q = query.trim();
    if (!q) {
      setResults(null);
      return;
    }
    void investApi
      .searchKnowledge(q, 20)
      .then(setResults)
      .catch((e) => {
        setResults([]);
        useAppStore.getState().showToast(`检索失败: ${String(e)}`);
      });
  };

  const scopeLabel = (hit: import("@/invest/types").InvestSearchHit): string => {
    if (hit.kind === "skill_version") return "Skill";
    if (hit.scope.startsWith("stock:")) {
      const code = hit.scope.slice(6);
      const market = marketOf(hit.scope, useInvestStore.getState().instruments);
      const tag = market === "cn" ? "" : ` ${MARKET_TAG[market] ?? ""}`;
      return `标的 ${code}${tag}`;
    }
    if (hit.scope.startsWith("sector:")) return `板块 ${hit.scope.slice(7)}`;
    return hit.scope;
  };

  return (
    <div className="invest-knowledge">
      <div className="invest-knowledge-search">
        <input
          ref={inputRef}
          value={query}
          placeholder="检索本地知识库（跨全部标的 / 板块的文档、事件与 Skill）"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") runSearch();
          }}
        />
      </div>
      {results === null ? (
        <div className="invest-detail-empty">输入关键词回车检索；结果按相关度排序。</div>
      ) : results.length === 0 ? (
        <div className="invest-detail-empty">没有匹配的文档。</div>
      ) : (
        <div className="invest-knowledge-results">
          {results.map((r) => (
            <button
              key={r.rel_path}
              className="invest-knowledge-hit"
              title={r.rel_path}
              onClick={() => void openSearchHit(r)}
            >
              <span className="invest-knowledge-hit-head">
                <span className="invest-knowledge-hit-scope">{scopeLabel(r)}</span>
                <span className="invest-knowledge-hit-title">{r.title}</span>
              </span>
              {r.snippet ? <span className="invest-knowledge-hit-snippet">{r.snippet}</span> : null}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
