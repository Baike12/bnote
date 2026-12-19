//! K-line window and technical-indicator reports.

use super::*;
use crate::invest::indicators;
use crate::invest::kline::{self, Period};
use crate::invest::model::Bar;
use crate::invest::sectors;
use rusqlite::Connection;

// ---------------------------------------------------------------------------
// kline
// ---------------------------------------------------------------------------

fn parse_period(period: &str) -> Result<Period, String> {
    match period.trim().to_ascii_lowercase().as_str() {
        "day" | "daily" | "d" => Ok(Period::Day),
        "week" | "weekly" | "w" => Ok(Period::Week),
        "month" | "monthly" | "m" => Ok(Period::Month),
        other => Err(format!(
            "INVALID_PERIOD: period 必须是 day / week / month，收到 {other:?}"
        )),
    }
}

fn period_name(period: Period) -> &'static str {
    match period {
        Period::Day => "day",
        Period::Week => "week",
        Period::Month => "month",
    }
}

/// Loads the newest `limit` bars of a scope in the requested period. Weekly and
/// monthly bars are resampled from enough daily bars to fill the window.
fn load_bars(
    conn: &Connection,
    info: &ScopeInfo,
    period: Period,
    limit: usize,
) -> Result<Vec<Bar>, String> {
    let factor = match period {
        Period::Day => 1,
        Period::Week => 6,
        Period::Month => 23,
    };
    let fetch = limit.saturating_mul(factor).clamp(1, 5000);
    let mut bars = match info.kind.as_str() {
        "sector" => sectors::query_bars(conn, &info.code, "", "", fetch, period)?,
        _ => {
            let daily = kline::query_bars(conn, &info.market, &info.code, "", "", fetch)?;
            match period {
                Period::Day => daily,
                _ => kline::resample(&daily, period),
            }
        }
    };
    if bars.len() > limit {
        bars = bars.split_off(bars.len() - limit);
    }
    Ok(bars)
}

fn bar_sources(bars: &[Bar]) -> String {
    let mut names: Vec<&str> = bars
        .iter()
        .map(|b| b.source.trim())
        .filter(|s| !s.is_empty())
        .collect();
    names.sort_unstable();
    names.dedup();
    if names.is_empty() {
        "未标注".to_string()
    } else {
        names.join(", ")
    }
}

/// A window summary of the newest `days` bars plus the last 12 OHLCV rows.
pub fn kline_text(
    conn: &Connection,
    scope: &str,
    period: &str,
    days: usize,
) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let period_enum = parse_period(period)?;
    let label = period_name(period_enum);
    let days = days.clamp(10, 250);
    let currency = scope_currency(conn, &info)?;
    let bars = load_bars(conn, &info, period_enum, days)?;

    let mut out = String::new();
    out.push_str(&format!("# invest_kline · {}\n", info.scope));
    out.push_str(&scope_identity(&info, &currency));
    out.push('\n');
    if bars.is_empty() {
        out.push_str(&format!(
            "period: {label} | bars: 0 | as_of: —\n本地库无该数据：{} 的 {label} K 线为空（本地 invest.db 的 kline_daily / sector_kline_daily 无该作用域行情）。请勿编造行情数据；先在投资界面导入或摄取 K 线。\n",
            info.scope
        ));
        out.push_str("来源: 本地 invest.db（kline_daily / sector_kline_daily；只读）\n");
        return Ok(truncate_output(&out));
    }

    let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
        return Ok(format!(
            "# invest_kline · {}\n本地库无该数据：{} 的 {label} K 线为空。\n",
            info.scope, info.scope
        ));
    };
    let closes: Vec<f64> = bars.iter().map(|b| b.close).collect();
    let range_return = if first.close != 0.0 {
        Some(last.close / first.close - 1.0)
    } else {
        None
    };
    let extremes = indicators::high_low(&bars, bars.len());
    let avg_volume = Some(bars.iter().map(|b| b.volume).sum::<f64>() / bars.len() as f64);
    let drawdown = indicators::max_drawdown(&closes);
    let (annualization, vol_definition) = match period_enum {
        Period::Day => (252.0, "日收益样本标准差 × √252"),
        Period::Week => (52.0, "周收益样本标准差 × √52"),
        Period::Month => (12.0, "月收益样本标准差 × √12"),
    };
    let volatility = indicators::annualized_volatility_with(&closes, annualization);

    out.push_str(&format!(
        "period: {label} | 条数: {} | 窗口: {} → {} | as_of: {} | 币种: {}\n",
        bars.len(),
        first.ts,
        last.ts,
        last.ts,
        currency
    ));
    out.push_str(&format!(
        "来源: 本地 invest.db（kline_daily / sector_kline_daily；bar source: {}；只读）\n",
        bar_sources(&bars)
    ));
    out.push_str("\n## 窗口摘要\n");
    out.push_str(&format!(
        "- 区间收益（首收盘 {:.2} → 末收盘 {:.2} {}）: {}\n",
        first.close,
        last.close,
        currency,
        fmt_signed_pct(range_return)
    ));
    match extremes {
        Some((high, low)) => out.push_str(&format!(
            "- 最高: {:.2}（{}） | 最低: {:.2}（{}）\n",
            high.value, high.date, low.value, low.date
        )),
        None => out.push_str("- 最高/最低: 数据不完整（—）\n"),
    }
    out.push_str(&format!(
        "- 均量: {} | 年化波动率（{vol_definition}）: {} | 最大回撤: {}\n",
        fmt_volume(avg_volume, &info.market),
        fmt_pct(volatility),
        fmt_pct(drawdown)
    ));

    let lots_note = if info.market == "cn" {
        "，1 手 = 100 股"
    } else {
        ""
    };
    out.push_str(&format!(
        "\n## 最近 12 根 OHLCV（最新在最后一行；volume 单位为股{lots_note}）\n"
    ));
    out.push_str("| date | open | high | low | close | volume(股) | amount |\n");
    out.push_str("|---|---|---|---|---|---|---|\n");
    let start = bars.len().saturating_sub(12);
    for bar in &bars[start..] {
        out.push_str(&format!(
            "| {} | {:.2} | {:.2} | {:.2} | {:.2} | {:.0} | {} |\n",
            bar.ts,
            bar.open,
            bar.high,
            bar.low,
            bar.close,
            bar.volume,
            fmt_money(bar.amount, &currency)
        ));
    }
    Ok(truncate_output(&out))
}

// ---------------------------------------------------------------------------
// indicators
// ---------------------------------------------------------------------------

fn sma_line(label: &str, value: Option<f64>, close: f64, currency: &str) -> String {
    match value {
        Some(v) => {
            let distance = if close != 0.0 {
                Some(v / close - 1.0)
            } else {
                None
            };
            format!(
                "- {label}: {:.2} {currency}（距离收盘 {}）\n",
                v,
                fmt_signed_pct(distance)
            )
        }
        None => format!("- {label}: 数据不足（—）\n"),
    }
}

/// Technical indicators from up to 500 daily bars, with definitions beside the
/// values so the model never has to remember a period or threshold.
pub fn indicators_text(conn: &Connection, scope: &str) -> Result<String, String> {
    let info = resolve_scope(conn, scope)?;
    let currency = scope_currency(conn, &info)?;
    let bars = load_bars(conn, &info, Period::Day, 500)?;
    let mut out = String::new();
    out.push_str(&format!("# invest_indicators · {}\n", info.scope));
    out.push_str(&scope_identity(&info, &currency));
    out.push('\n');
    if bars.is_empty() {
        out.push_str(
            "as_of: — | bars: 0\n本地库无该数据：该作用域没有日线 K 线，无法计算技术指标。请勿编造指标数值；先导入或摄取日线。\n来源: 本地 invest.db（kline_daily / sector_kline_daily；只读）\n",
        );
        return Ok(truncate_output(&out));
    }
    let Some(set) = indicators::compute(&bars) else {
        out.push_str("本地库中的日线收盘价含非有限值，无法计算技术指标（不输出 NaN）。\n");
        return Ok(truncate_output(&out));
    };

    out.push_str(&format!(
        "as_of: {} | bars: {}（取最近 500 根日线，实际 {} 根） | 最新收盘: {:.2} {} | bar source: {}\n",
        set.last_date,
        set.bars,
        set.bars,
        set.last_close,
        currency,
        bar_sources(&bars)
    ));
    out.push_str(
        "来源: 本地 invest.db（kline_daily / sector_kline_daily；指标由代码计算；只读）\n",
    );

    out.push_str("\n## 均线 SMA（简单移动平均；距离收盘 = SMA / 收盘 − 1）\n");
    for (label, value) in [
        ("SMA5", set.sma5),
        ("SMA10", set.sma10),
        ("SMA20", set.sma20),
        ("SMA60", set.sma60),
        ("SMA120", set.sma120),
        ("SMA200", set.sma200),
    ] {
        out.push_str(&sma_line(label, value, set.last_close, &currency));
    }

    out.push_str(
        "\n## MACD(12,26,9)（DIF = EMA12 − EMA26；DEA = EMA9(DIF)；柱 = 2 × (DIF − DEA)）\n",
    );
    match set.macd {
        Some(m) => out.push_str(&format!(
            "- DIF: {:.4} | DEA: {:.4} | 柱: {:.4}\n",
            m.dif, m.dea, m.histogram
        )),
        None => out.push_str("- 数据不足（需要至少 34 根日线）: —\n"),
    }

    out.push_str("\n## RSI(14)（Wilder 平滑；>70 超买，<30 超卖）\n");
    match set.rsi14 {
        Some(v) => {
            let zone = if v >= 70.0 {
                "超买"
            } else if v <= 30.0 {
                "超卖"
            } else {
                "中性"
            };
            out.push_str(&format!("- RSI14: {:.2}（{zone}）\n", v));
        }
        None => out.push_str("- RSI14: 数据不足（需要至少 15 根日线）: —\n"),
    }

    out.push_str("\n## BOLL(20,2)（中轨 = SMA20；上下轨 = 中轨 ± 2 × 总体标准差）\n");
    match set.boll {
        Some(b) => out.push_str(&format!(
            "- 上轨: {:.2} | 中轨: {:.2} | 下轨: {:.2} {currency}\n",
            b.upper, b.mid, b.lower
        )),
        None => out.push_str("- 数据不足（需要至少 20 根日线）: —\n"),
    }

    out.push_str("\n## ATR(14)（Wilder 平滑的真实波幅均值）\n");
    match set.atr14 {
        Some(v) => {
            let ratio = if set.last_close != 0.0 {
                Some(v / set.last_close)
            } else {
                None
            };
            out.push_str(&format!(
                "- ATR14: {:.2} {currency}（占收盘 {}）\n",
                v,
                fmt_pct(ratio)
            ));
        }
        None => out.push_str("- ATR14: 数据不足（需要至少 15 根日线）: —\n"),
    }

    out.push_str("\n## 量比（最新成交量 / 前 5 日均量）\n");
    out.push_str(&format!("- 量比: {}\n", fmt_num(set.volume_ratio, 2)));

    out.push_str("\n## 区间收益（收盘价相对 N 根前）\n");
    for (label, value) in [
        ("5 日", set.return_5),
        ("20 日", set.return_20),
        ("60 日", set.return_60),
        ("120 日", set.return_120),
        ("250 日", set.return_250),
    ] {
        out.push_str(&format!("- {label}: {}\n", fmt_signed_pct(value)));
    }

    out.push_str("\n## 52 周高低（最近 250 根日线）\n");
    match (&set.high_52w, &set.low_52w) {
        (Some(high), Some(low)) => out.push_str(&format!(
            "- 最高: {:.2} {}（{}） | 最低: {:.2} {}（{}）\n",
            high.value, currency, high.date, low.value, currency, low.date
        )),
        _ => out.push_str("- 52 周高低: 数据不足（—）\n"),
    }

    out.push_str("\n## 风险指标\n");
    out.push_str(&format!(
        "- 最大回撤（收盘价峰谷最大跌幅）: {}\n",
        fmt_pct(set.max_drawdown)
    ));
    out.push_str(&format!(
        "- 年化波动率（日收益样本标准差 × √252）: {}\n",
        fmt_pct(set.annual_volatility)
    ));
    Ok(truncate_output(&out))
}
