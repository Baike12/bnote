//! The invest data tools: read-only scoped queries over `invest.db`.
//!
//! The scope comes from `ToolContext.invest_scope`, never from tool input, so
//! one session can only reach its own instrument. Every query runs inside
//! `spawn_blocking`. Production reads open their own read-only connection on
//! `invest::db_path()` when the file exists — so the shared `AppState` mutex
//! is never held while a report reads Markdown/skill files and cannot stall
//! UI commands. Tests (and contexts without a file) use the injected
//! `ToolContext.invest_db` handle instead.

use serde_json::Value;

use crate::agent::tools::{ToolContext, ToolOutput};
use crate::invest::{db, report};

/// The eight tool names in dispatch order. The invest whitelist (`defs.rs`)
/// and schema table (`tools/schemas.rs`) are tested against this list.
pub(crate) const TOOL_NAMES: &[&str] = &[
    "invest_overview",
    "invest_kline",
    "invest_indicators",
    "invest_financials",
    "invest_fund_flow",
    "invest_events",
    "invest_peers",
    "invest_forecasts",
];

/// True for the eight `invest_*` data tools.
pub(crate) fn is_invest_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

/// One validated tool request; range checks clamp to the schema bounds and
/// malformed types fail loudly.
enum Request {
    Overview,
    Kline { period: String, days: usize },
    Indicators,
    Financials { limit: usize },
    FundFlow { days: usize },
    Events { query: Option<String>, limit: usize },
    Peers { limit: usize },
    Forecasts { limit: usize },
}

fn opt_u64(
    input: &Value,
    key: &str,
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(n)) => match n.as_u64() {
            Some(raw) => Ok((raw as usize).clamp(min, max)),
            None => Err(format!("INVALID_PARAM: {key} 必须是非负整数，收到 {n}")),
        },
        Some(other) => Err(format!("INVALID_PARAM: {key} 必须是整数，收到 {other}")),
    }
}

fn opt_string(input: &Value, key: &str) -> Result<Option<String>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.trim().to_string())),
        Some(other) => Err(format!("INVALID_PARAM: {key} 必须是字符串，收到 {other}")),
    }
}

fn period_param(input: &Value) -> Result<String, String> {
    match opt_string(input, "period")? {
        None => Ok("day".to_string()),
        Some(raw) if raw.is_empty() => Ok("day".to_string()),
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "day" | "daily" | "d" => Ok("day".to_string()),
            "week" | "weekly" | "w" => Ok("week".to_string()),
            "month" | "monthly" | "m" => Ok("month".to_string()),
            _ => Err(format!(
                "INVALID_PARAM: period 必须是 day / week / month，收到 {raw:?}"
            )),
        },
    }
}

fn parse_request(name: &str, input: &Value) -> Result<Request, String> {
    match name {
        "invest_overview" => Ok(Request::Overview),
        "invest_kline" => Ok(Request::Kline {
            period: period_param(input)?,
            days: opt_u64(input, "days", 60, 10, 250)?,
        }),
        "invest_indicators" => Ok(Request::Indicators),
        "invest_financials" => Ok(Request::Financials {
            limit: opt_u64(input, "limit", 8, 1, 16)?,
        }),
        "invest_fund_flow" => Ok(Request::FundFlow {
            days: opt_u64(input, "days", 10, 1, 60)?,
        }),
        "invest_events" => {
            let query = opt_string(input, "query")?.filter(|q| !q.is_empty());
            Ok(Request::Events {
                query,
                limit: opt_u64(input, "limit", 20, 1, 50)?,
            })
        }
        "invest_peers" => Ok(Request::Peers {
            limit: opt_u64(input, "limit", 10, 1, 30)?,
        }),
        "invest_forecasts" => Ok(Request::Forecasts {
            limit: opt_u64(input, "limit", 20, 1, 50)?,
        }),
        other => Err(format!("UNKNOWN_TOOL: 不是 invest_* 数据工具: {other}")),
    }
}

fn run_query(
    conn: &rusqlite::Connection,
    scope: &str,
    request: &Request,
) -> Result<String, String> {
    match request {
        Request::Overview => report::overview(conn, scope),
        Request::Kline { period, days } => report::kline_text(conn, scope, period, *days),
        Request::Indicators => report::indicators_text(conn, scope),
        Request::Financials { limit } => report::financials_text(conn, scope, *limit),
        Request::FundFlow { days } => report::fund_flow_text(conn, scope, *days),
        Request::Events { query, limit } => {
            report::events_text(conn, scope, query.as_deref(), *limit)
        }
        Request::Peers { limit } => report::peers_text(conn, scope, *limit),
        Request::Forecasts { limit } => report::forecasts_text(conn, scope, *limit),
    }
}

/// Opens the on-disk invest library read-only (the headless fallback path).
fn open_read_only(path: &std::path::Path) -> Result<rusqlite::Connection, String> {
    let conn =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("NO_DB: 无法只读打开本地投资库 {}: {e}", path.display()))?;
    conn.pragma_update(None, "busy_timeout", 5000)
        .map_err(|e| format!("DB_PRAGMA_FAILED: {e}"))?;
    Ok(conn)
}

/// Runs a read-only closure against the invest library. Prefer a dedicated
/// read-only connection on the on-disk library (no shared mutex, safe with the
/// app's WAL writer and file-reading reports); fall back to the injected
/// handle when no file exists (in-memory tests).
fn with_store<T>(
    shared: Option<db::Db>,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, String>,
) -> Result<T, String> {
    let path = crate::invest::db_path();
    if path.exists() {
        let conn = open_read_only(&path)?;
        return f(&conn);
    }
    if let Some(shared) = shared {
        return db::with_conn(&shared, f);
    }
    Err(format!(
        "NO_DB: 本地投资数据库不存在（{}）；请在投资模式中先打开数据",
        path.display()
    ))
}

/// Runs one `invest_*` tool for the session's scope. DB work runs on the
/// blocking pool; the returned text is already capped by the report layer.
pub(crate) async fn run(
    ctx: &ToolContext,
    name: &str,
    input: &Value,
) -> Result<ToolOutput, String> {
    let Some(scope) = ctx
        .invest_scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(
            "NO_INVEST_SCOPE: 当前会话没有投资作用域（invest_scope 为空），无法查询本地投资库"
                .to_string(),
        );
    };
    let scope = scope.to_string();
    let request = parse_request(name, input)?;
    let shared = ctx.invest_db.clone();
    let result = tokio::task::spawn_blocking(move || {
        with_store(shared, |conn| run_query(conn, &scope, &request))
    })
    .await
    .map_err(|e| format!("TASK_FAILED: invest 查询任务异常终止: {e}"))?;
    result.map(|text| ToolOutput::text(true, text))
}

/// The closed-database fallback card: names the scope and says the database is
/// unavailable so the model states the missing data instead of inventing it.
fn missing_db_card(scope: &str, error: &str) -> String {
    format!(
        "# 投资标的上下文\n当前作用域: {scope}\n标的: {scope}（名称/市场未知：本地投资数据库不可用）\n数据库不可用: {error}\n暂无行情/财务/资金流/事件数据；请如实说明数据缺失，不要编造任何数字。\n使用 invest_* 工具读取本地行情/财务/资金流/事件数据；数字必须带日期与来源；不要编造缺失数据。\n"
    )
}

/// The opening context card for an invest session (appended to the
/// `<system-reminder>` user context, never the system prompt).
pub(crate) fn context_card(ctx: &ToolContext) -> Option<String> {
    let scope = ctx
        .invest_scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let shared = ctx.invest_db.clone();
    let overview = with_store(shared, |conn| report::overview(conn, scope));
    let mut out = String::from("# 投资标的上下文\n");
    match overview {
        Ok(card) => {
            out.push_str(&format!("当前作用域: {scope}\n"));
            out.push_str(card.trim());
            out.push('\n');
            out.push_str(
                "\n使用 invest_* 工具读取本地行情/财务/资金流/事件数据；数字必须带日期与来源；不要编造缺失数据。\n",
            );
            Some(out)
        }
        Err(error) if error.starts_with("NO_DB") => Some(missing_db_card(scope, &error)),
        Err(error) => Some(format!(
            "# 投资标的上下文\n当前作用域: {scope}\n读取本地投资数据失败: {error}\n使用 invest_* 工具读取本地行情/财务/资金流/事件数据；数字必须带日期与来源；不要编造缺失数据。\n"
        )),
    }
}
