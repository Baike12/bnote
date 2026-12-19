//! Event-stream and Markdown-doc reports.

use super::*;
use crate::invest::docs;
use crate::invest::ingest;
use crate::invest::model::{DocInfo, Event};
use rusqlite::Connection;

// ---------------------------------------------------------------------------
// events + docs
// ---------------------------------------------------------------------------

fn doc_line(doc: &DocInfo, query: Option<&str>) -> String {
    let root = crate::invest::root_dir();
    let snippet = match docs::read_doc(&root, &doc.rel_path) {
        Ok(body) => match query {
            Some(q) => docs::snippet_around(&body, q, 80),
            None => text_excerpt(&body, 160),
        },
        Err(err) => format!("（正文不可读: {err}）"),
    };
    let mut line = format!(
        "- {} [{}] {} | path: {}",
        fmt_date_secs(doc.mtime),
        doc.kind,
        doc.title,
        doc.rel_path
    );
    if !snippet.trim().is_empty() {
        line.push_str(&format!("\n  > {}", snippet.trim()));
    }
    line.push('\n');
    line
}

/// Events of one scope matching `needle` in title/body/source. The filter is
/// in SQL (case-insensitive via `lower`/`instr`) so a match outside the newest
/// 500 rows is still found.
fn events_matching(
    conn: &Connection,
    scope: &str,
    needle: &str,
    limit: usize,
) -> Result<Vec<Event>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, scope, date, kind, title, body, source, url, sentiment
             FROM events
             WHERE scope = ?1
               AND (instr(lower(title), lower(?2)) > 0
                 OR instr(lower(body), lower(?2)) > 0
                 OR instr(lower(source), lower(?2)) > 0)
             ORDER BY date DESC, id DESC
             LIMIT ?3",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params![scope, needle, limit.clamp(1, 50)], |r| {
            Ok(Event {
                id: r.get(0)?,
                scope: r.get(1)?,
                date: r.get(2)?,
                kind: r.get(3)?,
                title: r.get(4)?,
                body: r.get(5)?,
                source: r.get(6)?,
                url: r.get(7)?,
                sentiment: r.get(8)?,
            })
        })
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("DB_READ_FAILED: {}", e))?);
    }
    Ok(out)
}

/// Scope events (optionally keyword-filtered) plus the scope's Markdown docs
/// (FTS matches when a query is given, all scope docs otherwise).
pub fn events_text(
    conn: &Connection,
    scope: &str,
    query: Option<&str>,
    limit: usize,
) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let limit = limit.clamp(1, 50);
    let query = query.map(str::trim).filter(|q| !q.is_empty());

    let events: Vec<Event> = match query {
        Some(q) => events_matching(conn, &info.scope, q, limit)?,
        None => ingest::list_events(conn, &info.scope, limit)?,
    };

    let docs_list: Vec<DocInfo> = match query {
        Some(q) => docs::search_scoped(conn, q, &info.scope, limit)?,
        None => {
            let mut list = docs::list_by_scope(conn, &info.scope)?;
            list.truncate(limit);
            list
        }
    };

    let event_date = events.first().map(|e| e.date.clone());
    let doc_date = docs_list.iter().map(|d| d.mtime).max().map(fmt_date_secs);
    let as_of = match (&event_date, &doc_date) {
        (Some(e), Some(d)) => format!("事件 {e} | 文档 {d}"),
        (Some(e), None) => format!("事件 {e} | 文档 —"),
        (None, Some(d)) => format!("事件 — | 文档 {d}"),
        (None, None) => "—".to_string(),
    };

    let mut out = String::new();
    out.push_str(&format!("# invest_events · {}\n", info.scope));
    out.push_str(&scope_market(conn, &info.scope)?);
    out.push('\n');
    out.push_str(&format!(
        "query: {} | 事件: {} 条 | 文档: {} 篇 | as_of: {}\n",
        match query {
            Some(q) => format!("{q:?}"),
            None => "（无，列出该作用域全部记录）".to_string(),
        },
        events.len(),
        docs_list.len(),
        as_of
    ));
    out.push_str(
        "来源: 本地 invest.db（events, docs 索引）+ 本地文档文件（~/.bnote/invest/）；只读\n",
    );

    out.push_str("\n## 事件（events，按日期倒序）\n");
    if events.is_empty() {
        match query {
            Some(q) => out.push_str(&format!(
                "- 本地库无该数据：{} 的 events 在关键词 {q:?} 下没有命中（不要编造事件）。\n",
                info.scope
            )),
            None => out.push_str(&format!(
                "- 本地库无该数据：{} 的 events 为空（不要编造事件）。\n",
                info.scope
            )),
        }
    } else {
        for event in &events {
            out.push_str(&format!(
                "- {} [{}] {} | source: {} | url: {}\n",
                event.date,
                event.kind,
                event.title,
                dash(&event.source),
                dash(&event.url)
            ));
            let excerpt = text_excerpt(&event.body, 200);
            if !excerpt.is_empty() {
                out.push_str(&format!("  > {excerpt}\n"));
            }
        }
    }

    out.push_str("\n## 文档（docs，仅当前作用域）\n");
    if docs_list.is_empty() {
        match query {
            Some(q) => out.push_str(&format!(
                "- 本地库无该数据：{} 的文档索引中没有匹配 {q:?} 的文档（不要编造文档内容）。\n",
                info.scope
            )),
            None => out.push_str(&format!(
                "- 本地库无该数据：{} 的文档索引为空（不要编造文档内容）。\n",
                info.scope
            )),
        }
    } else {
        for doc in &docs_list {
            out.push_str(&doc_line(doc, query));
        }
    }
    Ok(truncate_output(&out))
}
