//! Peer comparison and forecast-history reports.

use super::*;
use crate::invest::forecast;
use crate::invest::instruments;
use crate::invest::model::{Instrument, Snapshot};
use rusqlite::Connection;

// ---------------------------------------------------------------------------
// peers
// ---------------------------------------------------------------------------

/// Same-sector / same-industry peers with their latest snapshot metrics.
pub fn peers_text(conn: &Connection, scope: &str, limit: usize) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let limit = limit.clamp(1, 30);
    let currency = scope_currency(conn, &info)?;
    let mut basis = String::new();
    let mut members: Vec<Instrument> = Vec::new();
    if info.kind == "sector" {
        basis = format!("板块 {} 成员（instruments.sector_code）", info.code);
        members = sectors::members(conn, &info.code)?;
    } else if let Some(inst) = &info.instrument {
        if let Some(sector_code) = inst
            .sector_code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            basis = format!("同板块 sector_code={sector_code}（不含自身）");
            members = sectors::members(conn, sector_code)?
                .into_iter()
                .filter(|m| !(m.market == inst.market && m.code == inst.code))
                .collect();
        }
        if members.is_empty() && !inst.industry.trim().is_empty() {
            basis = format!("同行业 industry={}（不含自身）", inst.industry.trim());
            members = instruments::same_industry(
                conn,
                inst.industry.trim(),
                Some((&inst.market, &inst.code)),
                200,
            )?;
        }
    }
    members.truncate(limit);

    let snaps: Vec<Option<Snapshot>> = members
        .iter()
        .map(|m| instruments::get_snapshot(conn, &m.market, &m.code))
        .collect::<Result<Vec<_>, String>>()?;
    let latest_fetch = snaps
        .iter()
        .flatten()
        .map(|s| s.fetched_at)
        .max()
        .filter(|t| *t > 0);

    let mut out = String::new();
    out.push_str(&format!("# invest_peers · {}\n", info.scope));
    out.push_str(&scope_identity(&info, &currency));
    out.push('\n');
    out.push_str(&format!(
        "basis: {} | 同行: {} 只 | limit: {} | as_of: 快照 {}\n",
        if basis.is_empty() { "—" } else { &basis },
        members.len(),
        limit,
        latest_fetch
            .map(fmt_timestamp)
            .unwrap_or_else(|| "—".to_string())
    ));
    out.push_str("来源: 本地 invest.db（instruments, snapshots；只读）\n");

    if members.is_empty() {
        out.push_str(&format!(
            "\n本地库无同行数据：{} 未登记 sector_code / industry（或对应板块下没有其他标的）。不要编造同行公司。\n",
            info.scope
        ));
        return Ok(truncate_output(&out));
    }

    out.push_str("\n| code | name | market | price | change | PE | 总市值 |\n");
    out.push_str("|---|---|---|---|---|---|---|\n");
    for (member, snap) in members.iter().zip(snaps.iter()) {
        let cur = currency_for(&member.market, snap.as_ref());
        let change = snap.as_ref().and_then(|s| match (s.price, s.prev_close) {
            (Some(p), Some(pc)) if pc != 0.0 => Some((p - pc) / pc),
            _ => None,
        });
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {} | {} |\n",
            member.code,
            member.name,
            member.market,
            fmt_price(snap.as_ref().and_then(|s| s.price), &cur),
            fmt_signed_pct(change),
            fmt_num(snap.as_ref().and_then(|s| s.pe), 2),
            fmt_money(snap.as_ref().and_then(|s| s.market_cap), &cur),
        ));
    }
    Ok(truncate_output(&out))
}

// ---------------------------------------------------------------------------
// forecasts
// ---------------------------------------------------------------------------

/// Forecast history plus the settled-accuracy summary for one scope.
pub fn forecasts_text(conn: &Connection, scope: &str, limit: usize) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let limit = limit.clamp(1, 50);
    let rows = forecast::list(conn, &info.scope, limit)?;
    let accuracy = forecast::accuracy(conn, &info.scope)?;

    let mut out = String::new();
    out.push_str(&format!("# invest_forecasts · {}\n", info.scope));
    out.push_str(&scope_market(conn, &info.scope)?);
    out.push('\n');
    out.push_str(&format!(
        "as_of: {} | 条数: {} | limit: {}\n",
        rows.first()
            .map(|f| f.as_of.clone())
            .unwrap_or_else(|| "—".to_string()),
        rows.len(),
        limit
    ));
    out.push_str("来源: 本地 invest.db（forecasts；只读）\n");

    if rows.is_empty() {
        out.push_str(&format!(
            "\n本地库无该数据：{} 尚无预测记录（forecasts 为空）。不要编造预测历史。\n",
            info.scope
        ));
        return Ok(truncate_output(&out));
    }

    out.push_str("\n## 准确率汇总（仅统计已结算 score IS NOT NULL 的预测）\n");
    match accuracy {
        Some((n, avg, hit)) => out.push_str(&format!(
            "- 已结算: {} 条 | 平均得分: {:.3}（0–1） | 命中率(score≥0.7): {}\n",
            n,
            avg,
            fmt_pct(Some(hit))
        )),
        None => out.push_str("- 尚无已结算预测（—）\n"),
    }

    out.push_str("\n## 预测历史（最新在前）\n");
    out.push_str("| as_of | target_date | direction | expected_move | confidence | actual_move | score | skill_version | mode |\n");
    out.push_str("|---|---|---|---|---|---|---|---|---|\n");
    for row in &rows {
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {} | {} | {} | {} |\n",
            row.as_of,
            row.target_date,
            row.direction,
            fmt_signed_pct(row.expected_move),
            fmt_pct(Some(row.confidence)),
            fmt_signed_pct(row.actual_move),
            fmt_num(row.score, 3),
            row.skill_version,
            row.mode,
        ));
    }
    Ok(truncate_output(&out))
}
