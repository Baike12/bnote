//! Local-first research over the invest database.
//!
//! The invest agent's tools live here as pure functions of the SQLite
//! connection (and the invest document root): scope resolution, bar windows,
//! the session's context block and the tool answers. The agent tool layer
//! (`agent/tools/invest.rs`) only parses JSON arguments, records each answer as
//! evidence and wraps errors — so every rule is testable without a model.
//!
//! Data source rule: tools read the local database and local documents only;
//! the read path never touches the network. External information arrives
//! through the user's other surfaces (WebFetch, ingest).

use rusqlite::Connection;
use serde_json::Value;

use crate::invest::db::{self, Db};
use crate::invest::forecast as ledger;
use crate::invest::kline::Period;
use crate::invest::model::Bar;
use crate::invest::{docs, ingest, instruments, kline, sectors, skill};

pub mod compute;
pub mod forecast;
pub mod fundamentals;
pub mod market;

#[cfg(test)]
mod tests;

pub const SOURCE_LOCAL_DB: &str = "本地行情库";
pub const SOURCE_LOCAL_DOCS: &str = "本地文档";
pub const SOURCE_COMPUTED: &str = "本地计算";
pub const SOURCE_LEDGER: &str = "预测账本";
pub const SOURCE_LONGBRIDGE: &str = "长桥";
pub const SOURCE_LONGBRIDGE_LIVE: &str = "长桥实时";

/// One tool answer: what the evidence header says, and the JSON payload the
/// model reads.
#[derive(Debug, Clone)]
pub struct Answer {
    pub label: String,
    pub as_of: Option<String>,
    pub source: &'static str,
    pub data: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetKind {
    Stock,
    Sector,
    Market,
    Other,
}

/// A resolved invest scope: `stock:600519`, `sector:801120`, `market`, or a
/// scope without market data (portfolio).
#[derive(Debug, Clone)]
pub struct Target {
    pub scope: String,
    pub kind: TargetKind,
    pub code: String,
    pub market: String,
    pub name: String,
    pub industry: Option<String>,
    pub sector_code: Option<String>,
    pub sector_name: Option<String>,
}

impl Target {
    /// "贵州茅台(600519)" / "食品饮料(801120)" / "全市场".
    pub fn label(&self) -> String {
        let name = self.name.trim();
        match self.kind {
            TargetKind::Market => "全市场".to_string(),
            _ if name.is_empty() || name == self.code => {
                if self.code.is_empty() {
                    self.scope.clone()
                } else {
                    self.code.clone()
                }
            }
            _ => format!("{name}({})", self.code),
        }
    }

    pub fn kind_text(&self) -> &'static str {
        match self.kind {
            TargetKind::Stock => "stock",
            TargetKind::Sector => "sector",
            TargetKind::Market => "market",
            TargetKind::Other => "other",
        }
    }

    /// Whether a price series exists for this target (stock or sector).
    pub fn require_series(&self) -> Result<(), String> {
        match self.kind {
            TargetKind::Stock | TargetKind::Sector => Ok(()),
            _ => Err(format!(
                "NO_SERIES: 作用域 {} 没有行情序列；请在 stock:<代码> 或 sector:<代码> 作用域下调用，或用 scope 参数指定标的/板块",
                self.scope
            )),
        }
    }
}

/// A safe scope code: no path separators, no leading dot, no whitespace.
fn valid_code(code: &str) -> bool {
    !code.is_empty()
        && !code.starts_with('.')
        && code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// Resolves a scope string into its identity against the local database.
pub fn resolve(conn: &Connection, scope: &str) -> Result<Target, String> {
    let scope = scope.trim();
    if scope == "market" {
        return Ok(Target {
            scope: scope.to_string(),
            kind: TargetKind::Market,
            code: String::new(),
            market: String::new(),
            name: "全市场".to_string(),
            industry: None,
            sector_code: None,
            sector_name: None,
        });
    }
    let Some((kind, code)) = scope.split_once(':') else {
        return Err(format!(
            "INVALID_SCOPE: {scope}（应为 stock:<代码>、sector:<代码> 或 market）"
        ));
    };
    if !valid_code(code) {
        return Err(format!("INVALID_SCOPE: {scope}"));
    }
    match kind {
        "stock" => {
            let market = instruments::market_for(conn, None, code, "cn")?;
            let inst = instruments::get(conn, &market, code)?;
            let name = inst
                .as_ref()
                .map(|i| i.name.clone())
                .unwrap_or_else(|| code.to_string());
            let industry = inst
                .as_ref()
                .map(|i| i.industry.clone())
                .filter(|i| !i.trim().is_empty());
            let sector_code = inst.as_ref().and_then(|i| i.sector_code.clone());
            let sector_name = match &sector_code {
                Some(sector) => sectors::list(conn)?
                    .into_iter()
                    .find(|s| &s.code == sector)
                    .map(|s| s.name),
                None => None,
            };
            Ok(Target {
                scope: format!("stock:{code}"),
                kind: TargetKind::Stock,
                code: code.to_string(),
                market,
                name,
                industry,
                sector_code,
                sector_name,
            })
        }
        "sector" => {
            let sector = sectors::list(conn)?.into_iter().find(|s| s.code == code);
            let name = sector
                .as_ref()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| code.to_string());
            Ok(Target {
                scope: format!("sector:{code}"),
                kind: TargetKind::Sector,
                code: code.to_string(),
                market: String::new(),
                name,
                industry: None,
                sector_code: None,
                sector_name: None,
            })
        }
        "portfolio" => Ok(Target {
            scope: scope.to_string(),
            kind: TargetKind::Other,
            code: code.to_string(),
            market: String::new(),
            name: code.to_string(),
            industry: None,
            sector_code: None,
            sector_name: None,
        }),
        _ => Err(format!(
            "INVALID_SCOPE: {scope}（应为 stock:<代码>、sector:<代码> 或 market）"
        )),
    }
}

/// The scope a tool call works on: its explicit `scope` argument, else the
/// session's invest scope.
pub fn target_for(
    conn: &Connection,
    default_scope: Option<&str>,
    requested: Option<&str>,
) -> Result<Target, String> {
    let scope = requested
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| default_scope.map(str::trim).filter(|s| !s.is_empty()))
        .ok_or_else(|| {
            "NO_SCOPE: 本次会话没有投资作用域；请用 scope 参数指定 stock:<代码> 或 sector:<代码>"
                .to_string()
        })?;
    resolve(conn, scope)
}

/// The money unit shown to the model: 元 for CNY/unknown, the currency code
/// otherwise (H1: a snapshot's currency labels every monetary field).
pub fn price_unit(conn: &Connection, target: &Target) -> String {
    let currency = match target.kind {
        TargetKind::Stock => instruments::get_snapshot(conn, &target.market, &target.code)
            .ok()
            .flatten()
            .and_then(|snapshot| snapshot.currency),
        _ => None,
    };
    match currency.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        None | Some("CNY") | Some("RMB") => "元".to_string(),
        Some(other) => other.to_string(),
    }
}

/// The daily or resampled bars of a stock/sector target, oldest first, capped
/// at `sessions` bars (2..=5000).
pub fn load_bars(
    conn: &Connection,
    target: &Target,
    sessions: usize,
    period: Period,
) -> Result<Vec<Bar>, String> {
    target.require_series()?;
    let sessions = sessions.clamp(2, 5000);
    let daily = match target.kind {
        TargetKind::Stock => kline::query_bars(conn, &target.market, &target.code, "", "", 5000)?,
        TargetKind::Sector => sectors::query_bars(conn, &target.code, "", "", 5000, Period::Day)?,
        _ => Vec::new(),
    };
    let ordered = match period {
        Period::Day => daily,
        Period::Week | Period::Month => kline::resample(&daily, period),
    };
    let skip = ordered.len().saturating_sub(sessions);
    Ok(ordered.into_iter().skip(skip).collect())
}

/// All daily bars of a target (up to 5000).
pub fn daily_bars(conn: &Connection, target: &Target) -> Result<Vec<Bar>, String> {
    load_bars(conn, target, 5000, Period::Day)
}

/// The distinct, non-empty source labels of a bar window, in order.
pub fn sources_of(bars: &[Bar]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for bar in bars {
        let source = bar.source.trim();
        if !source.is_empty() && !out.iter().any(|s| s == source) {
            out.push(source.to_string());
        }
    }
    out
}

/// A warning when a window mixes sources: one series with two provenances is
/// worth naming before the model treats it as one consistent history.
pub fn mixed_sources_note(sources: &[String]) -> Option<String> {
    (sources.len() > 1).then(|| format!("数据来源不统一: {}", sources.join("、")))
}

/// The bar coverage of one target (count, first date, last date, sources).
pub fn coverage(
    conn: &Connection,
    target: &Target,
) -> Result<(usize, Option<String>, Option<String>, Vec<String>), String> {
    match target.kind {
        TargetKind::Stock => {
            let (count, first, last): (i64, Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT count(*), min(ts), max(ts) FROM kline_daily WHERE market=?1 AND code=?2",
                    rusqlite::params![target.market, target.code],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
            let mut stmt = conn
                .prepare("SELECT DISTINCT source FROM kline_daily WHERE market=?1 AND code=?2 ORDER BY source")
                .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
            let rows = stmt
                .query_map(rusqlite::params![target.market, target.code], |r| {
                    r.get::<_, String>(0)
                })
                .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
            let mut sources = Vec::new();
            for row in rows {
                let source = row.map_err(|e| format!("DB_READ_FAILED: {}", e))?;
                if !source.trim().is_empty() {
                    sources.push(source);
                }
            }
            Ok((count as usize, first, last, sources))
        }
        TargetKind::Sector => {
            let (count, first, last): (i64, Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT count(*), min(ts), max(ts) FROM sector_kline_daily WHERE code=?1",
                    rusqlite::params![target.code],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
            let sources = if count > 0 {
                vec!["sector_index".to_string()]
            } else {
                Vec::new()
            };
            Ok((count as usize, first, last, sources))
        }
        _ => Ok((0, None, None, Vec::new())),
    }
}

/// The rendered `<invest-context>` block injected into an invest session's
/// system prompt: the scope, its identity, the local data coverage and the
/// skill version. It states what exists so the model neither invents data nor
/// re-checks the whole database before its first call.
pub fn session_context(db: Option<&Db>, scope: Option<&str>) -> Option<String> {
    let mut out = String::from("## 投资研究上下文\n\n");
    let Some(scope) = scope.map(str::trim).filter(|s| !s.is_empty()) else {
        out.push_str("- 当前作用域: 未指定（调用数据工具时用 scope 参数指定 stock:<代码> 或 sector:<代码>）\n");
        return Some(out);
    };
    let Some(db) = db else {
        out.push_str(&format!(
            "- 当前作用域: {scope}\n- 本地行情库: 未打开（本会话只能使用文档与技能）\n"
        ));
        return Some(out);
    };
    let info = db::with_conn(db, |conn| -> Result<String, String> {
        let target = match resolve(conn, scope) {
            Ok(target) => target,
            Err(e) => {
                return Ok(format!(
                "- 当前作用域: {scope}（无法解析: {e}）\n- 本地行情库: ~/.bnote/invest/invest.db\n"
            ))
            }
        };
        let mut lines = vec![format!(
            "- 当前作用域: {}（{} {}）",
            target.scope,
            target.kind_text(),
            target.label()
        )];
        if target.kind == TargetKind::Stock {
            let mut parts = vec![format!("市场 {}", target.market)];
            if let Some(sector) = &target.sector_code {
                let name = target.sector_name.as_deref().unwrap_or("");
                parts.push(format!("板块 {name}({sector})"));
            }
            lines.push(format!("- 标的身份: {}", parts.join("，")));
        }
        lines.push(
            "- 本地行情库: ~/.bnote/invest/invest.db（研究工具只读本地数据，不访问网络）".into(),
        );
        match coverage(conn, &target) {
            Ok((count, first, last, sources)) => {
                if count == 0 {
                    lines.push("- 数据覆盖: 本地还没有该作用域的日线数据".into());
                } else {
                    let source_text = if sources.is_empty() {
                        String::new()
                    } else {
                        format!("，来源 {}", sources.join("、"))
                    };
                    lines.push(format!(
                        "- 数据覆盖: 日线 {count} 根（{} 至 {}）{source_text}",
                        first.unwrap_or_default(),
                        last.unwrap_or_default(),
                    ));
                }
            }
            Err(e) => lines.push(format!("- 数据覆盖: 读取失败（{e}）")),
        }
        if target.kind == TargetKind::Stock {
            if let Ok(Some(snap)) = instruments::get_snapshot(conn, &target.market, &target.code) {
                let price = snap
                    .price
                    .map(|p| format!("{p}"))
                    .unwrap_or_else(|| "无现价".into());
                lines.push(format!(
                    "- 快照: 现价 {price}，抓取于 {}",
                    crate::invest::risk::iso_from_unix(snap.fetched_at)
                ));
            } else {
                lines.push("- 快照: 本地没有快照数据".into());
            }
            let reports = instruments::financials(conn, &target.market, &target.code, 16)
                .map(|v| v.len())
                .unwrap_or(0);
            let flow = instruments::fund_flow(conn, &target.market, &target.code, 120)
                .map(|v| v.len())
                .unwrap_or(0);
            lines.push(format!("- 财务 {reports} 期，资金流 {flow} 个交易日"));
        }
        let events = ingest::list_events(conn, &target.scope, 50)
            .map(|v| v.len())
            .unwrap_or(0);
        let docs_count = docs::list_by_scope(conn, &target.scope)
            .map(|v| v.len())
            .unwrap_or(0);
        lines.push(format!("- 事件 {events} 条，本地文档 {docs_count} 篇"));
        let forecasts = ledger::list(conn, &target.scope, 500).unwrap_or_default();
        let settled = forecasts.iter().filter(|f| f.score.is_some()).count();
        if !forecasts.is_empty() {
            lines.push(format!(
                "- 预测账本: {} 条预测（已结算 {settled} 条）",
                forecasts.len()
            ));
        }
        let root = crate::invest::root_dir();
        match skill::read_bundle(&root, &target.scope) {
            Ok(bundle) => lines.push(format!(
                "- 作用域技能: v{}（用 read_skill 读取 SKILL.md 与 MEMORY.md）",
                bundle.version
            )),
            Err(_) => lines.push("- 作用域技能: 尚未建立（用 read_skill 查看或按需维护）".into()),
        }
        if target.kind == TargetKind::Market {
            lines.push(
                "- 注意: market 作用域没有行情序列；行情、指标、风险与预测工具请用 scope 参数指定具体标的或板块"
                    .into(),
            );
        }
        if target.kind == TargetKind::Other {
            lines.push(
                "- 注意: 该作用域没有行情序列；数据工具只支持 stock:、sector: 与 market".into(),
            );
        }
        Ok(lines.join("\n"))
    });
    match info {
        Ok(text) => out.push_str(&text),
        Err(e) => out.push_str(&format!(
            "- 当前作用域: {scope}\n- 本地行情库读取失败: {e}\n"
        )),
    }
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Some(out)
}

/// A validated `YYYY-MM-DD` calendar date.
pub fn is_day(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.len() == 10 && crate::invest::risk::days_between(trimmed, trimmed).is_some()
}
