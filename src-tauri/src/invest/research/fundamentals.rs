//! Local fundamental and knowledge tool answers: financial reports, fund flow,
//! events, instrument search and the document corpus.

use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::invest::research::{
    price_unit, Answer, Target, TargetKind, SOURCE_LOCAL_DB, SOURCE_LOCAL_DOCS,
};
use crate::invest::{docs, ingest, instruments, sectors};

fn require_stock(target: &Target, what: &str) -> Result<(), String> {
    match target.kind {
        TargetKind::Stock => Ok(()),
        _ => Err(format!(
            "INVALID_SCOPE: {what}只有股票作用域有数据；当前作用域是 {}",
            target.scope
        )),
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// Financial report periods of a stock, newest first.
pub fn financials(conn: &Connection, target: &Target, limit: usize) -> Result<Answer, String> {
    require_stock(target, "财务数据")?;
    let reports = instruments::financials(conn, &target.market, &target.code, limit.clamp(1, 16))?;
    let unit = price_unit(conn, target);
    let mut notes = vec![format!(
        "金额字段单位为{unit}；同比、利润率、ROE/ROA、资产负债率等比率字段为 0–1 小数（0.25 表示 25%）"
    )];
    if reports.is_empty() {
        notes.push("本地数据库没有该标的的财务数据".to_string());
    }
    let as_of = reports
        .first()
        .map(|r| format!("{} {}", r.fiscal_year, r.fiscal_period));
    let data_reports =
        serde_json::to_value(&reports).map_err(|e| format!("JSON_FAILED: financials: {e}"))?;
    let data = json!({
        "scope": target.scope,
        "name": target.name,
        "code": target.code,
        "count": reports.len(),
        "reports": data_reports,
        "units": format!("金额单位为{unit}；比率为 0–1 小数"),
        "notes": notes,
    });
    Ok(Answer {
        label: target.label(),
        as_of,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

/// Recent fund-flow days of a stock, oldest first, with the window's sums.
pub fn fund_flow(conn: &Connection, target: &Target, limit: usize) -> Result<Answer, String> {
    require_stock(target, "资金流数据")?;
    let days = instruments::fund_flow(conn, &target.market, &target.code, limit.clamp(1, 120))?;
    let unit = price_unit(conn, target);
    let mut notes = vec![format!(
        "金额单位为{unit}；change_ratio、net_ratio、main_ratio、turnover 为 0–1 小数；main_net 为主力净流入，net_amount 为总净流入"
    )];
    if days.is_empty() {
        notes.push("本地数据库没有该标的的资金流数据".to_string());
    }
    let main_sum: Option<f64> = {
        let values: Vec<f64> = days.iter().filter_map(|d| d.main_net).collect();
        (!values.is_empty()).then(|| values.iter().sum())
    };
    let net_sum: Option<f64> = {
        let values: Vec<f64> = days.iter().filter_map(|d| d.net_amount).collect();
        (!values.is_empty()).then(|| values.iter().sum())
    };
    let as_of = days.last().map(|d| d.date.clone());
    let data_days =
        serde_json::to_value(&days).map_err(|e| format!("JSON_FAILED: fund_flow: {e}"))?;
    let data = json!({
        "scope": target.scope,
        "name": target.name,
        "code": target.code,
        "count": days.len(),
        "from": days.first().map(|d| d.date.clone()),
        "through": as_of,
        "summary": {
            "main_net_sum": main_sum,
            "net_amount_sum": net_sum,
        },
        "days": data_days,
        "units": format!("金额单位为{unit}；比率为 0–1 小数"),
        "notes": notes,
    });
    Ok(Answer {
        label: target.label(),
        as_of,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

/// The event stream of the target's scope, newest first.
pub fn events(conn: &Connection, target: &Target, limit: usize) -> Result<Answer, String> {
    let events = ingest::list_events(conn, &target.scope, limit.clamp(1, 50))?;
    let mut notes: Vec<String> = Vec::new();
    if events.is_empty() {
        notes.push("本地事件库没有该作用域的记录；可用 invest_docs 查本地文档".to_string());
    }
    let mut rows = Vec::new();
    for event in &events {
        let truncated = event.body.chars().count() > 1200;
        rows.push(json!({
            "id": event.id,
            "date": event.date,
            "kind": event.kind,
            "title": event.title,
            "body": truncate_chars(&event.body, 1200),
            "body_truncated": truncated,
            "source": event.source,
            "url": event.url,
            "sentiment": event.sentiment,
        }));
    }
    let as_of = events.first().map(|e| e.date.clone());
    let data = json!({
        "scope": target.scope,
        "name": target.name,
        "code": target.code,
        "count": rows.len(),
        "events": rows,
        "notes": notes,
    });
    Ok(Answer {
        label: target.label(),
        as_of,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

/// Finds instruments and sectors by code prefix or name substring; a sector
/// code lists that sector's members instead.
pub fn instruments(
    conn: &Connection,
    query: &str,
    sector: Option<&str>,
    watch: bool,
    limit: usize,
) -> Result<Answer, String> {
    let query = query.trim();
    let limit = limit.clamp(1, 100);
    let sector_code = sector
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.strip_prefix("sector:").unwrap_or(s).to_string());
    let mut notes: Vec<String> = Vec::new();
    let found = match &sector_code {
        Some(code) => {
            let mut members = sectors::members(conn, code)?;
            if !query.is_empty() {
                members.retain(|i| {
                    i.code.starts_with(query)
                        || i.name.to_lowercase().contains(&query.to_lowercase())
                });
            }
            if watch {
                members.retain(|i| i.watch);
            }
            if members.is_empty() {
                notes.push(format!("板块 {code} 没有符合条件的成分股记录"));
            }
            members
        }
        None => {
            let found = instruments::list(conn, query, watch, limit)?;
            if found.is_empty() {
                notes.push("本地标的列表没有匹配的记录；可换代码前缀或名称关键词".to_string());
            }
            found
        }
    };
    let found = found.into_iter().take(limit).collect::<Vec<_>>();
    let matched_sectors: Vec<Value> = sectors::list(conn)?
        .into_iter()
        .filter(|s| {
            if let Some(code) = &sector_code {
                &s.code == code
            } else if query.is_empty() {
                false
            } else {
                let needle = query.to_lowercase();
                s.code.starts_with(query) || s.name.to_lowercase().contains(&needle)
            }
        })
        .map(|s| json!({ "code": s.code, "name": s.name, "level": s.level, "parent": s.parent }))
        .collect();
    let label = match (&sector_code, query.is_empty()) {
        (Some(code), _) => format!("板块 {code} 成分股"),
        (None, false) => format!("搜索 {query}"),
        (None, true) if watch => "关注列表".to_string(),
        (None, true) => "标的列表".to_string(),
    };
    let data_instruments =
        serde_json::to_value(&found).map_err(|e| format!("JSON_FAILED: instruments: {e}"))?;
    let data = json!({
        "count": found.len(),
        "instruments": data_instruments,
        "sectors": matched_sectors,
        "notes": notes,
    });
    Ok(Answer {
        label,
        as_of: None,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

/// Local documents: read one by index path, full-text search by query, or
/// list one scope's documents.
pub fn docs(
    conn: &Connection,
    root: &Path,
    path: Option<&str>,
    query: Option<&str>,
    scope: Option<&str>,
    limit: usize,
) -> Result<Answer, String> {
    let path = path.map(str::trim).filter(|s| !s.is_empty());
    let query = query.map(str::trim).filter(|s| !s.is_empty());
    let scope = scope.map(str::trim).filter(|s| !s.is_empty());
    let limit = limit.clamp(1, 20);
    if let Some(path) = path {
        let content = docs::read_doc(root, path)?;
        let total = content.chars().count();
        let truncated = total > 20_000;
        let mut notes = Vec::new();
        if truncated {
            notes.push(format!("文档共 {total} 字符，已截断为前 20000 字符"));
        }
        let data = json!({
            "path": path,
            "content": truncate_chars(&content, 20_000),
            "truncated": truncated,
            "notes": notes,
        });
        return Ok(Answer {
            label: path.to_string(),
            as_of: None,
            source: SOURCE_LOCAL_DOCS,
            data,
        });
    }
    if let Some(query) = query {
        let found = docs::search(conn, query, (limit * 3).min(100))?;
        let mut notes: Vec<String> = Vec::new();
        let mut hits = Vec::new();
        for doc in found {
            if let Some(want) = scope {
                if doc.scope != want {
                    continue;
                }
            }
            if hits.len() >= limit {
                break;
            }
            let snippet = match docs::read_doc(root, &doc.rel_path) {
                Ok(body) => docs::snippet_around(&body, query, 80),
                Err(e) => {
                    notes.push(format!("{} 无法读取: {e}", doc.rel_path));
                    String::new()
                }
            };
            hits.push(json!({
                "rel_path": doc.rel_path,
                "scope": doc.scope,
                "kind": doc.kind,
                "title": doc.title,
                "snippet": snippet,
            }));
        }
        if hits.is_empty() {
            notes.push(format!("本地文档索引没有匹配 {query} 的文档"));
        }
        let count = hits.len();
        let data = json!({
            "query": query,
            "scope": scope,
            "count": count,
            "hits": hits,
            "notes": notes,
        });
        return Ok(Answer {
            label: format!("搜索 {query}"),
            as_of: None,
            source: SOURCE_LOCAL_DOCS,
            data,
        });
    }
    if let Some(scope) = scope {
        let list = docs::list_by_scope(conn, scope)?;
        let mut notes: Vec<String> = Vec::new();
        if list.is_empty() {
            notes.push("本地文档索引没有该作用域的文档；可先在投资界面刷新文档索引".to_string());
        }
        let count = list.len();
        let rows = list.into_iter().take(limit.max(20)).collect::<Vec<_>>();
        let data = json!({
            "scope": scope,
            "count": count,
            "docs": serde_json::to_value(&rows).map_err(|e| format!("JSON_FAILED: docs: {e}"))?,
            "notes": notes,
        });
        return Ok(Answer {
            label: format!("{scope} 文档列表"),
            as_of: None,
            source: SOURCE_LOCAL_DOCS,
            data,
        });
    }
    Err("INVALID_INPUT: 需要 path、query、scope 三个参数之一".to_string())
}
