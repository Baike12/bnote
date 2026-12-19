//! Financials and fund-flow reports.

use super::*;
use crate::invest::instruments;
use crate::invest::model::{Financial, FundFlowDay};
use rusqlite::Connection;

// ---------------------------------------------------------------------------
// financials
// ---------------------------------------------------------------------------

/// Financial report periods, newest first, amounts in the quote currency and
/// 0–1 ratios as percentages.
pub fn financials_text(conn: &Connection, scope: &str, limit: usize) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let limit = limit.clamp(1, 16);
    let currency = scope_currency(conn, &info)?;
    let mut out = String::new();
    out.push_str(&format!("# invest_financials · {}\n", info.scope));
    out.push_str(&scope_identity(&info, &currency));
    out.push('\n');
    if info.kind != "stock" {
        out.push_str(&format!(
            "as_of: — | 条数: 0\n本地库无该数据：财务摘要（financials）按个股存储，{} 是板块作用域。请勿编造财务数字。\n来源: 本地 invest.db（financials；只读）\n",
            info.scope
        ));
        return Ok(truncate_output(&out));
    }
    let rows: Vec<Financial> = instruments::financials(conn, &info.market, &info.code, limit)?;
    if rows.is_empty() {
        out.push_str("as_of: — | 条数: 0\n");
        out.push_str(&format!(
            "本地库无该数据：{} 的财务摘要（financials）为空。\n",
            info.scope
        ));
        if info.market != "cn" {
            out.push_str(&format!(
                "本市场（{}）暂无内置财务数据源——内置数据源只覆盖 A 股（cn）；请勿编造财务数字。\n",
                info.market
            ));
        } else {
            out.push_str("请先在投资界面摄取或导入财务数据；不要编造。\n");
        }
        out.push_str("来源: 本地 invest.db（financials；只读）\n");
        return Ok(truncate_output(&out));
    }
    let latest = format!("{}{}", rows[0].fiscal_year, rows[0].fiscal_period);
    out.push_str(&format!(
        "as_of: {}（最新报告期，最新在前） | 条数: {} | limit: {} | 币种: {}\n",
        latest,
        rows.len(),
        limit,
        currency
    ));
    out.push_str("来源: 本地 invest.db（financials；只读）\n");
    out.push_str("单位: 金额为 ");
    out.push_str(&currency);
    out.push_str("；比率为 0–1 小数 ×100 显示为 %；current_ratio 为倍数；EPS 为每股收益。\n");
    out.push_str("\n| period | revenue | revenue_yoy | net_profit | net_profit_yoy | deduct_profit | op_cashflow | EPS | gross_margin | net_margin | ROE | ROA | debt_ratio | current_ratio |\n");
    out.push_str("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n");
    for row in &rows {
        out.push_str(&format!(
            "| {}{} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} |\n",
            row.fiscal_year,
            row.fiscal_period,
            fmt_money(row.revenue, &currency),
            fmt_pct(row.revenue_yoy),
            fmt_money(row.net_profit, &currency),
            fmt_pct(row.net_profit_yoy),
            fmt_money(row.deduct_profit, &currency),
            fmt_money(row.op_cashflow, &currency),
            fmt_num(row.eps, 2),
            fmt_pct(row.gross_margin),
            fmt_pct(row.net_margin),
            fmt_pct(row.roe),
            fmt_pct(row.roa),
            fmt_pct(row.debt_ratio),
            fmt_num(row.current_ratio, 2),
        ));
    }
    Ok(truncate_output(&out))
}

// ---------------------------------------------------------------------------
// fund flow
// ---------------------------------------------------------------------------

fn sum_present(values: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    let mut total = 0.0;
    let mut any = false;
    for value in values.flatten().filter(|v| v.is_finite()) {
        total += value;
        any = true;
    }
    any.then_some(total)
}

fn cumulative_line(label: &str, rows: &[FundFlowDay], n: usize, currency: &str) -> String {
    let start = rows.len().saturating_sub(n);
    let slice = &rows[start..];
    let net = sum_present(slice.iter().map(|r| r.net_amount));
    let main = sum_present(slice.iter().map(|r| r.main_net));
    format!(
        "- {label}: net_amount 合计 {} | main_net 合计 {}（使用 {} 条）\n",
        fmt_money(net, currency),
        fmt_money(main, currency),
        slice.len()
    )
}

/// Daily fund flow newest first with 3/5-day cumulative amounts.
pub fn fund_flow_text(conn: &Connection, scope: &str, days: usize) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let days = days.clamp(1, 60);
    let currency = scope_currency(conn, &info)?;
    let mut out = String::new();
    out.push_str(&format!("# invest_fund_flow · {}\n", info.scope));
    out.push_str(&scope_identity(&info, &currency));
    out.push('\n');
    if info.kind != "stock" {
        out.push_str(&format!(
            "as_of: — | 条数: 0\n本地库无该数据：资金流（fund_flow）按个股存储，{} 是板块作用域。请勿编造资金流数字。\n来源: 本地 invest.db（fund_flow；只读）\n",
            info.scope
        ));
        return Ok(truncate_output(&out));
    }
    let rows: Vec<FundFlowDay> = instruments::fund_flow(conn, &info.market, &info.code, days)?;
    if rows.is_empty() {
        out.push_str("as_of: — | 条数: 0\n");
        out.push_str(&format!(
            "本地库无该数据：{} 的资金流（fund_flow）为空。\n",
            info.scope
        ));
        if info.market != "cn" {
            out.push_str(&format!(
                "本市场（{}）暂无内置资金流数据源——内置数据源只覆盖 A 股（cn）；请勿编造资金流数字。\n",
                info.market
            ));
        } else {
            out.push_str("请先在投资界面摄取或导入资金流数据；不要编造。\n");
        }
        out.push_str("来源: 本地 invest.db（fund_flow；只读）\n");
        return Ok(truncate_output(&out));
    }
    let latest = rows
        .last()
        .map(|r| r.date.clone())
        .unwrap_or_else(|| "—".to_string());
    out.push_str(&format!(
        "as_of: {}（最新交易日，最新在前） | 条数: {} | limit: {} | 币种: {}\n",
        latest,
        rows.len(),
        days,
        currency
    ));
    out.push_str("来源: 本地 invest.db（fund_flow；只读）\n");
    out.push_str("单位: 金额为 ");
    out.push_str(&currency);
    out.push_str(
        "；change_ratio / turnover / net_ratio / main_ratio 为 0–1 小数 ×100 显示为 %。\n",
    );
    out.push_str("\n| date | close | change_ratio | turnover | net_amount | net_ratio | main_net | main_ratio |\n");
    out.push_str("|---|---|---|---|---|---|---|---|\n");
    for row in rows.iter().rev() {
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {} | {} | {} |\n",
            row.date,
            fmt_num(row.close, 2),
            fmt_signed_pct(row.change_ratio),
            fmt_pct(row.turnover),
            fmt_money(row.net_amount, &currency),
            fmt_signed_pct(row.net_ratio),
            fmt_money(row.main_net, &currency),
            fmt_signed_pct(row.main_ratio),
        ));
    }
    out.push_str("\n## 累计资金流（窗口内最近 N 个交易日求和）\n");
    out.push_str(&cumulative_line("近 3 日", &rows, 3, &currency));
    out.push_str(&cumulative_line("近 5 日", &rows, 5, &currency));
    Ok(truncate_output(&out))
}
