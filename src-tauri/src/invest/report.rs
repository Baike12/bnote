//! Scoped CSV-free data reports: query `invest.db` for one scope and render
//! compact Markdown for the invest agent's tools and opening context card.
//!
//! Every report states its `as_of`, row count and source, formats numbers
//! through the project unit contract (amounts in the quote currency, 0–1
//! ratios ×100 with `%`, volumes in shares with the 1 手 = 100 股 note), and
//! says plainly when the local database has no rows so the model never invents
//! data.

use rusqlite::{Connection, OptionalExtension};

use crate::invest::docs;
use crate::invest::instruments;
use crate::invest::kline;
use crate::invest::model::{parse_scope, Instrument, Snapshot};
use crate::invest::sectors;
use crate::invest::skill;

/// Hard cap on every tool result; the model sees at most this many characters.
pub const MAX_OUTPUT_CHARS: usize = 12_000;

/// Truncates on a character boundary and names the cap.
pub fn truncate_output(text: &str) -> String {
    let total = text.chars().count();
    if total <= MAX_OUTPUT_CHARS {
        return text.to_string();
    }
    const MARKER: &str = "\n…（输出已截断：超过 12000 字符，仅保留前部）";
    let keep = MAX_OUTPUT_CHARS.saturating_sub(MARKER.chars().count());
    let mut out: String = text.chars().take(keep).collect();
    out.push_str(MARKER);
    out
}

// ---------------------------------------------------------------------------
// Formatting helpers (the unit contract in one place)
// ---------------------------------------------------------------------------

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite())
}

fn dash(value: &str) -> &str {
    if value.trim().is_empty() {
        "—"
    } else {
        value
    }
}

fn fmt_num(value: Option<f64>, digits: usize) -> String {
    match finite(value) {
        Some(v) => format!("{:.*}", digits, v),
        None => "—".to_string(),
    }
}

/// A 0–1 fraction printed as a percentage (`0.342 → "34.20%"`).
fn fmt_pct(value: Option<f64>) -> String {
    match finite(value) {
        Some(v) => format!("{:.2}%", v * 100.0),
        None => "—".to_string(),
    }
}

/// A signed 0–1 fraction printed as a percentage (`0.015 → "+1.50%"`).
fn fmt_signed_pct(value: Option<f64>) -> String {
    match finite(value) {
        Some(v) => format!("{}{:.2}%", if v > 0.0 { "+" } else { "" }, v * 100.0),
        None => "—".to_string(),
    }
}

/// An amount in the quote currency, compacted the zh-CN way (万 / 亿 / 万亿).
fn fmt_money(value: Option<f64>, currency: &str) -> String {
    let Some(v) = finite(value) else {
        return "—".to_string();
    };
    let abs = v.abs();
    let body = if abs >= 1e12 {
        format!("{:.2} 万亿", v / 1e12)
    } else if abs >= 1e8 {
        format!("{:.2} 亿", v / 1e8)
    } else if abs >= 1e4 {
        format!("{:.2} 万", v / 1e4)
    } else {
        format!("{:.2}", v)
    };
    format!("{body} {currency}")
}

fn fmt_price(value: Option<f64>, currency: &str) -> String {
    match finite(value) {
        Some(v) => format!("{:.2} {currency}", v),
        None => "—".to_string(),
    }
}

/// Volumes are stored in shares. A-share lots (1 手 = 100 股) ride beside the
/// share count so the model never divides by 100 on its own; hk/us quotes use
/// shares only.
fn fmt_volume(value: Option<f64>, market: &str) -> String {
    match finite(value) {
        Some(v) if market == "cn" => format!("{:.0} 股 ({:.0} 手)", v, v / 100.0),
        Some(v) => format!("{:.0} 股", v),
        None => "—".to_string(),
    }
}

fn fmt_timestamp(secs: i64) -> String {
    if secs <= 0 {
        return "—".to_string();
    }
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = kline::civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02} UTC",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60
    )
}

fn fmt_date_secs(secs: i64) -> String {
    if secs <= 0 {
        return "—".to_string();
    }
    let (y, m, d) = kline::civil_from_days(secs.div_euclid(86_400));
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn text_excerpt(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max_chars {
        return flat;
    }
    let mut out: String = flat.chars().take(max_chars).collect();
    out.push('…');
    out
}

// ---------------------------------------------------------------------------
// Scope resolution
// ---------------------------------------------------------------------------

/// A parsed and resolved scope: `stock:<code>` resolves its market from the
/// instrument master (fallback `cn`); `sector:<code>` is a CN sector index.
#[derive(Debug, Clone)]
pub struct ScopeInfo {
    pub scope: String,
    pub kind: String,
    pub code: String,
    pub market: String,
    pub name: Option<String>,
    pub instrument: Option<Instrument>,
}

/// Parses and resolves a scope. Rejects anything but `stock:<code>` and
/// `sector:<code>` with a safe code segment.
pub fn resolve_scope(conn: &Connection, scope: &str) -> Result<ScopeInfo, String> {
    let scope = scope.trim();
    let (kind, code) = parse_scope(scope).ok_or_else(|| {
        format!("INVALID_SCOPE: 无法解析作用域 {scope:?}（应形如 stock:600519 或 sector:801010）")
    })?;
    let safe = !code.is_empty()
        && !code.starts_with('.')
        && code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
    if !safe {
        return Err(format!("INVALID_SCOPE: {scope}"));
    }
    match kind {
        "stock" => {
            let market = instruments::market_for(conn, None, code, "cn")?;
            let instrument = instruments::get(conn, &market, code)?;
            let name = instrument.as_ref().map(|i| i.name.clone());
            Ok(ScopeInfo {
                scope: scope.to_string(),
                kind: "stock".to_string(),
                code: code.to_string(),
                market,
                name,
                instrument,
            })
        }
        "sector" => {
            let sector = sectors::list(conn)?.into_iter().find(|s| s.code == code);
            let name = sector.map(|s| s.name);
            Ok(ScopeInfo {
                scope: scope.to_string(),
                kind: "sector".to_string(),
                code: code.to_string(),
                market: "cn".to_string(),
                name,
                instrument: None,
            })
        }
        other => Err(format!(
            "INVALID_SCOPE: 投资数据工具只支持 stock:<code> 或 sector:<code>，收到 {other}"
        )),
    }
}

/// The quote currency: the snapshot's own currency first, then the market
/// default (cn → CNY, hk → HKD, us → USD).
pub fn currency_for(market: &str, snapshot: Option<&Snapshot>) -> String {
    if let Some(currency) = snapshot
        .and_then(|s| s.currency.as_deref())
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        return currency.to_ascii_uppercase();
    }
    match market.to_ascii_lowercase().as_str() {
        "cn" => "CNY".to_string(),
        "hk" => "HKD".to_string(),
        "us" => "USD".to_string(),
        "" => "未知".to_string(),
        _ => market.to_ascii_uppercase(),
    }
}

fn snapshot_for(conn: &Connection, info: &ScopeInfo) -> Result<Option<Snapshot>, String> {
    if info.kind == "stock" {
        instruments::get_snapshot(conn, &info.market, &info.code)
    } else {
        Ok(None)
    }
}

fn scope_currency(conn: &Connection, info: &ScopeInfo) -> Result<String, String> {
    let snap = snapshot_for(conn, info)?;
    Ok(currency_for(&info.market, snap.as_ref()))
}

fn scope_identity(info: &ScopeInfo, currency: &str) -> String {
    let mut line = format!(
        "scope: {} | kind: {} | code: {}",
        info.scope, info.kind, info.code
    );
    if info.kind == "stock" {
        line.push_str(&format!(" | market: {} | 币种: {}", info.market, currency));
    } else {
        line.push_str(" | market: cn（板块指数） | 币种: CNY");
    }
    if let Some(name) = &info.name {
        line.push_str(&format!(" | 名称: {name}"));
    }
    line
}

/// One-line scope identity shared by the context card and tool headers.
pub fn scope_market(conn: &Connection, scope: &str) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let currency = scope_currency(conn, &info)?;
    Ok(scope_identity(&info, &currency))
}

// ---------------------------------------------------------------------------
// Coverage helpers
// ---------------------------------------------------------------------------

fn bar_coverage(
    conn: &Connection,
    info: &ScopeInfo,
) -> Result<(i64, Option<String>, Option<String>), String> {
    if info.kind == "sector" {
        conn.query_row(
            "SELECT count(*), min(ts), max(ts) FROM sector_kline_daily WHERE code=?1",
            rusqlite::params![info.code],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))
    } else {
        conn.query_row(
            "SELECT count(*), min(ts), max(ts) FROM kline_daily WHERE market=?1 AND code=?2",
            rusqlite::params![info.market, info.code],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))
    }
}

fn fund_flow_coverage(
    conn: &Connection,
    info: &ScopeInfo,
) -> Result<(i64, Option<String>), String> {
    if info.kind != "stock" {
        return Ok((0, None));
    }
    conn.query_row(
        "SELECT count(*), max(date) FROM fund_flow WHERE market=?1 AND code=?2",
        rusqlite::params![info.market, info.code],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(|e| format!("DB_QUERY_FAILED: {}", e))
}

fn financial_coverage(
    conn: &Connection,
    info: &ScopeInfo,
) -> Result<(i64, Option<String>), String> {
    if info.kind != "stock" {
        return Ok((0, None));
    }
    let count: i64 = conn
        .query_row(
            "SELECT count(*) FROM financials WHERE market=?1 AND code=?2",
            rusqlite::params![info.market, info.code],
            |r| r.get(0),
        )
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let latest: Option<(i64, String)> = conn
        .query_row(
            "SELECT fiscal_year, fiscal_period FROM financials
             WHERE market=?1 AND code=?2
             ORDER BY fiscal_year DESC, fiscal_period DESC LIMIT 1",
            rusqlite::params![info.market, info.code],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    Ok((count, latest.map(|(y, p)| format!("{y}{p}"))))
}

fn event_coverage(conn: &Connection, scope: &str) -> Result<(i64, Option<String>), String> {
    conn.query_row(
        "SELECT count(*), max(date) FROM events WHERE scope=?1",
        rusqlite::params![scope],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(|e| format!("DB_QUERY_FAILED: {}", e))
}

fn coverage_line(count: i64, latest: Option<&str>, info: &ScopeInfo, table: &str) -> String {
    if info.kind != "stock" {
        return format!("本地库无该数据（{table} 按个股存储，板块作用域没有）");
    }
    if count > 0 {
        return format!("{count} 条 | 最新 {}", latest.unwrap_or("—"));
    }
    if info.market != "cn" {
        format!(
            "本地库无该数据（{table} 为空；{} 市场暂无内置数据源，仅 A 股有）",
            info.market
        )
    } else {
        format!("本地库无该数据（{table} 为空）")
    }
}

// ---------------------------------------------------------------------------
// overview
// ---------------------------------------------------------------------------

/// The scope card: identity, latest snapshot, bar coverage and which local
/// datasets exist (kept well under 2,000 characters).
pub fn overview(conn: &Connection, scope: &str) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let snap = snapshot_for(conn, &info)?;
    let currency = currency_for(&info.market, snap.as_ref());
    let (bars_count, first_bar, last_bar) = bar_coverage(conn, &info)?;
    let (flow_count, flow_latest) = fund_flow_coverage(conn, &info)?;
    let (fin_count, fin_latest) = financial_coverage(conn, &info)?;
    let (event_count, event_latest) = event_coverage(conn, &info.scope)?;
    let docs_list = docs::list_by_scope(conn, &info.scope)?;
    let skill_line = match skill::read_bundle(&crate::invest::root_dir(), &info.scope) {
        Ok(bundle) => format!("v{}（已存在；用 read_skill 读取）", bundle.version),
        Err(_) => "尚未创建（read_skill 读取当前作用域技能；不存在时返回 NOT_FOUND）".to_string(),
    };

    let snap_time = snap.as_ref().map(|s| fmt_timestamp(s.fetched_at));
    let snap_date = snap.as_ref().map(|s| fmt_date_secs(s.fetched_at));
    let mut out = String::new();
    out.push_str(&format!("# invest_overview · {}\n", info.scope));
    out.push_str(&scope_identity(&info, &currency));
    out.push('\n');
    match (&info.instrument, info.kind.as_str()) {
        (Some(inst), _) => out.push_str(&format!(
            "标的: {} {} | industry: {} | sector_code: {} | kind: {} | watch: {}\n",
            inst.code,
            inst.name,
            dash(&inst.industry),
            dash(inst.sector_code.as_deref().unwrap_or("")),
            dash(&inst.kind),
            if inst.watch { "是" } else { "否" }
        )),
        (None, "sector") => out.push_str(&format!(
            "板块: {} {}（sectors；申万骨架或自定义板块）\n",
            info.code,
            info.name.as_deref().unwrap_or("—")
        )),
        (None, _) => out
            .push_str("标的: 标的主库（instruments）无该记录（本地可能仍有它的行情/事件/文档）\n"),
    }
    out.push_str(&format!(
        "as_of: 快照 {} | 日线最新 {}\n",
        snap_time.as_deref().unwrap_or("—"),
        last_bar.as_deref().unwrap_or("—")
    ));
    out.push_str("来源: 本地 invest.db（instruments, snapshots, kline_daily, fund_flow, financials, events, docs；只读）\n");

    out.push_str("\n## 最新快照（snapshots）\n");
    match &snap {
        Some(s) => {
            let change = match (s.price, s.prev_close) {
                (Some(p), Some(pc)) if pc != 0.0 => Some((p - pc) / pc),
                _ => None,
            };
            out.push_str(&format!(
                "- price: {} | change: {} | prev_close: {}\n",
                fmt_price(s.price, &currency),
                fmt_signed_pct(change),
                fmt_price(s.prev_close, &currency)
            ));
            out.push_str(&format!(
                "- 开/高/低: {} / {} / {} | 币种: {} | fetched_at: {}\n",
                fmt_price(s.open, &currency),
                fmt_price(s.high, &currency),
                fmt_price(s.low, &currency),
                currency,
                fmt_timestamp(s.fetched_at)
            ));
            out.push_str(&format!(
                "- 成交量: {} | 成交额: {} | 换手率: {} | 振幅: {}\n",
                fmt_volume(s.volume, &info.market),
                fmt_money(s.amount, &currency),
                fmt_pct(s.turnover),
                fmt_pct(s.amplitude)
            ));
            out.push_str(&format!(
                "- PE: {} | PB: {} | 总市值: {} | 流通市值: {} | 涨停: {} | 跌停: {} | 量比: {}\n",
                fmt_num(s.pe, 2),
                fmt_num(s.pb, 2),
                fmt_money(s.market_cap, &currency),
                fmt_money(s.float_cap, &currency),
                fmt_num(s.limit_up, 2),
                fmt_num(s.limit_down, 2),
                fmt_num(s.volume_ratio, 2)
            ));
        }
        None => out.push_str("本地库无该数据：snapshots 中无该作用域的最新快照。\n"),
    }

    out.push_str("\n## 数据覆盖\n");
    if bars_count > 0 {
        out.push_str(&format!(
            "- K 线（日线）: {} 根 | {} → {}\n",
            bars_count,
            first_bar.as_deref().unwrap_or("—"),
            last_bar.as_deref().unwrap_or("—")
        ));
    } else {
        out.push_str("- K 线（日线）: 本地库无该数据（kline_daily / sector_kline_daily 为空）\n");
    }
    out.push_str(&format!(
        "- 快照: {}\n",
        match &snap_time {
            Some(t) => format!("有（{t}）"),
            None => "本地库无该数据".to_string(),
        }
    ));
    out.push_str(&format!(
        "- 资金流: {}\n",
        coverage_line(flow_count, flow_latest.as_deref(), &info, "fund_flow")
    ));
    out.push_str(&format!(
        "- 财务: {}\n",
        coverage_line(fin_count, fin_latest.as_deref(), &info, "financials")
    ));
    out.push_str(&format!(
        "- 事件: {}\n",
        if event_count > 0 {
            format!(
                "{} 条 | 最新 {}",
                event_count,
                event_latest.as_deref().unwrap_or("—")
            )
        } else {
            "本地库无该数据（events 为空）".to_string()
        }
    ));
    out.push_str(&format!(
        "- 文档: {}\n",
        if docs_list.is_empty() {
            "本地库无该数据（docs 索引为空）".to_string()
        } else {
            let latest = docs_list.iter().map(|d| d.mtime).max().unwrap_or(0);
            format!("{} 篇 | 最新 {}", docs_list.len(), fmt_date_secs(latest))
        }
    ));
    out.push_str(&format!("- Skill: {skill_line}\n"));
    if let (Some(sd), Some(ld)) = (snap_date.as_deref(), last_bar.as_deref()) {
        if sd != "—" && sd != ld {
            out.push_str(&format!(
                "注意: 快照日期 ({sd}) 与 K 线最新日期 ({ld}) 不一致，引用时请分别标注日期。\n"
            ));
        }
    }
    Ok(truncate_output(&out))
}

mod events;
mod fundamentals;
mod market;
mod peers;
#[cfg(test)]
mod tests;

pub use events::events_text;
pub use fundamentals::{financials_text, fund_flow_text};
pub use market::{indicators_text, kline_text};
pub use peers::{forecasts_text, peers_text};
