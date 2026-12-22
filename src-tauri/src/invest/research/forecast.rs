//! Recording an agent forecast into the shared ledger.
//!
//! The agent's prediction goes through the same `forecasts` table as the rule
//! replay (mode `agent`), tied to the scope's current skill version, and is
//! settled against the actual bars as soon as they exist — the same scoring the
//! replay uses, so the forecast tab and the `skill_signal` backtest read both
//! modes without a special path.

use std::path::Path;

use rusqlite::Connection;
use serde_json::json;

use crate::invest::forecast::{self, Prediction};
use crate::invest::kline::Period;
use crate::invest::research::{is_day, load_bars, Answer, Target, SOURCE_LEDGER};
use crate::invest::risk::{add_days, days_between};
use crate::invest::skill;

/// The forecast tool's arguments, after JSON parsing.
#[derive(Debug, Clone)]
pub struct ForecastInput {
    pub direction: String,
    pub expected_move: f64,
    pub confidence: f64,
    pub rationale: String,
    /// Trading sessions ahead (1..=60, default 5).
    pub horizon: usize,
    /// The session the forecast reads up to; the default is the latest bar.
    pub as_of: Option<String>,
}

/// Adds `horizon` sessions to `as_of`, skipping Saturdays and Sundays. Used
/// only when the local data has no future bar to name the target date.
fn estimate_target_date(as_of: &str, horizon: usize) -> Result<String, String> {
    let mut current = as_of.to_string();
    let mut counted = 0usize;
    while counted < horizon {
        let next = add_days(&current, 1)
            .ok_or_else(|| format!("INVALID_INPUT: as_of {as_of} 不是合法日期"))?;
        // 1970-01-01 was a Thursday: days 2 and 3 of its week are Saturday
        // and Sunday.
        let weekday = days_between("1970-01-01", &next)
            .ok_or_else(|| format!("INVALID_INPUT: as_of {as_of} 不是合法日期"))?;
        let weekend = matches!(weekday.rem_euclid(7), 2 | 3);
        current = next;
        if !weekend {
            counted += 1;
        }
    }
    Ok(current)
}

/// Validates the forecast, records it in the ledger under the scope's skill
/// version and settles it when the target bars already exist.
pub fn record_forecast(
    conn: &Connection,
    root: &Path,
    target: &Target,
    input: &ForecastInput,
) -> Result<Answer, String> {
    target.require_series()?;
    let direction = input.direction.trim().to_ascii_lowercase();
    if !matches!(direction.as_str(), "up" | "down" | "flat") {
        return Err(format!(
            "INVALID_INPUT: direction 必须是 up、down 或 flat，收到 {}",
            input.direction
        ));
    }
    if !input.expected_move.is_finite() || !(-0.5..=0.5).contains(&input.expected_move) {
        return Err(
            "INVALID_INPUT: expected_move 是小数幅度（0.03 表示 +3%），范围 -0.5 到 0.5"
                .to_string(),
        );
    }
    match direction.as_str() {
        "up" if input.expected_move <= 0.0 => {
            return Err("INVALID_INPUT: direction=up 需要 expected_move > 0".to_string())
        }
        "down" if input.expected_move >= 0.0 => {
            return Err("INVALID_INPUT: direction=down 需要 expected_move < 0".to_string())
        }
        "flat" if input.expected_move.abs() > 0.01 => {
            return Err("INVALID_INPUT: direction=flat 需要 |expected_move| <= 0.01".to_string())
        }
        _ => {}
    }
    if !input.confidence.is_finite() || !(0.0..=1.0).contains(&input.confidence) {
        return Err("INVALID_INPUT: confidence 是 0 到 1 的小数".to_string());
    }
    let rationale = input.rationale.trim();
    if rationale.is_empty() {
        return Err("INVALID_INPUT: rationale 不能为空".to_string());
    }
    if rationale.chars().count() > 4000 {
        return Err("INVALID_INPUT: rationale 过长（最多 4000 字符）".to_string());
    }
    if input.horizon == 0 || input.horizon > 60 {
        return Err("INVALID_INPUT: horizon 是 1 到 60 的交易日数".to_string());
    }
    let bars = load_bars(conn, target, 5000, Period::Day)?;
    if bars.is_empty() {
        return Err(format!(
            "NO_DATA: 本地行情库没有 {} 的日线数据，无法记录预测",
            target.label()
        ));
    }
    let as_of = match input
        .as_of
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(day) => {
            if !is_day(day) {
                return Err(format!(
                    "INVALID_INPUT: as_of 需要 YYYY-MM-DD 日期，收到 {day}"
                ));
            }
            if !bars.iter().any(|b| b.ts == day) {
                let last = bars.last().map(|b| b.ts.as_str()).unwrap_or("");
                return Err(format!(
                    "NO_DATA: as_of {day} 不是数据中的交易日（数据截至 {last}）"
                ));
            }
            day.to_string()
        }
        None => bars.last().map(|b| b.ts.clone()).unwrap_or_default(),
    };
    let index = bars
        .iter()
        .position(|b| b.ts == as_of)
        .ok_or_else(|| format!("NOT_FOUND: as_of {as_of} vanished from the bar window"))?;
    let target_date = match bars.get(index + input.horizon) {
        Some(bar) => bar.ts.clone(),
        None => estimate_target_date(&as_of, input.horizon)?,
    };
    let skill_version = match skill::read_bundle(root, &target.scope) {
        Ok(bundle) => format!("v{}", bundle.version),
        Err(_) => "v1".to_string(),
    };
    let static_direction: &'static str = match direction.as_str() {
        "up" => "up",
        "down" => "down",
        _ => "flat",
    };
    let prediction = Prediction {
        direction: static_direction,
        expected_move: input.expected_move,
        confidence: input.confidence,
        rationale: rationale.to_string(),
    };
    let id = forecast::record(
        conn,
        &target.scope,
        &skill_version,
        &as_of,
        &target_date,
        &prediction,
        "agent",
    )?;
    let settled_now =
        forecast::settle(conn, &target.market, &target.code, id, input.horizon)?.is_some();
    let stored = forecast::get(conn, id)?
        .ok_or_else(|| format!("NOT_FOUND: forecast {id} vanished after record"))?;
    let mut notes: Vec<String> = Vec::new();
    if settled_now || stored.score.is_some() {
        notes.push(format!(
            "目标日 {target_date} 的行情已在库中，已按实际涨跌自动结算评分"
        ));
    } else {
        notes.push(format!(
            "预测已写入账本（模式 agent，skill_version {skill_version}）；目标日 {target_date} 的行情到达后，读取预测列表或调用结算时会自动评分"
        ));
    }
    let forecast_json =
        serde_json::to_value(&stored).map_err(|e| format!("JSON_FAILED: forecast: {e}"))?;
    let data = json!({
        "recorded": true,
        "forecast": forecast_json,
        "horizon": input.horizon,
        "settled": stored.score.is_some(),
        "notes": notes,
    });
    let label = format!(
        "{} {} {:+.2}% / {}日",
        target.label(),
        direction,
        input.expected_move * 100.0,
        input.horizon
    );
    Ok(Answer {
        label,
        as_of: Some(stored.as_of.clone()),
        source: SOURCE_LEDGER,
        data,
    })
}
