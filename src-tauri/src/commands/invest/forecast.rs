use super::*;

/// Runs the rule predictor for one `as_of`, records it, and settles it when
/// the actual bars exist. The agent path produces the same records through
/// its own tool (the prediction contract is identical).
#[tauri::command]
pub async fn invest_forecast_replay(
    state: State<'_, AppState>,
    scope: String,
    market: String,
    code: String,
    as_of: Option<String>,
    horizon: Option<usize>,
) -> CmdResult<crate::invest::model::Forecast> {
    let horizon = horizon.unwrap_or(5);
    db_task(state.invest_db.clone(), move |conn| {
        let bars = kline::query_bars(conn, &market, &code, "", "", 5000)?;
        if bars.is_empty() {
            return Err("NO_DATA: no bars for this scope — import K-line data first".to_string());
        }
        // The default as-of anchors to the **data**, not the wall clock: a
        // replay of a stale dataset must predict the last settleable point in
        // it, and the wall-clock date lands outside the data entirely (blind
        // test: `NOT_FOUND: as_of … is not a trading day` on every replay).
        // Explicit date = "10 trading bars back from today" is requested by
        // the caller passing a concrete ISO date; an empty string anchors to
        // the last bar with data after it.
        let resolved_as_of = match as_of.as_deref() {
            Some(date) if !date.is_empty() => {
                if !bars.iter().any(|b| b.ts == date) {
                    let last = bars.last().map(|b| b.ts.as_str()).unwrap_or("");
                    return Err(format!(
                        "NO_DATA: as_of {date} is not a trading day in the data (data ends {last})"
                    ));
                }
                date.to_string()
            }
            // Default: horizon bars before the end — the last point that can
            // actually settle against known data.
            _ => {
                let idx = bars.len().saturating_sub(horizon + 1);
                bars[idx].ts.clone()
            }
        };
        let p = invest::forecast::rule_forecast(&bars, &resolved_as_of, horizon)?;
        let (target, _) = invest::forecast::actual_move(&bars, &resolved_as_of, horizon)
            .unwrap_or((String::new(), 0.0));
        let id =
            invest::forecast::record(conn, &scope, "rule", &resolved_as_of, &target, &p, "replay")?;
        let settled = invest::forecast::settle(conn, &market, &code, id, horizon)?;
        let list = invest::forecast::list(conn, &scope, 1)?;
        list.into_iter()
            .next()
            .filter(|f| f.id == id)
            .map(|f| {
                let _ = settled;
                f
            })
            .ok_or_else(|| "NOT_FOUND: forecast vanished after record".to_string())
    })
    .await
}

/// Settles every replay forecast of the scope that now has actual data.
#[tauri::command]
pub async fn invest_forecast_settle(
    state: State<'_, AppState>,
    scope: String,
    market: String,
    code: String,
    horizon: Option<usize>,
) -> CmdResult<usize> {
    let horizon = horizon.unwrap_or(5);
    db_task(state.invest_db.clone(), move |conn| {
        let pending = invest::forecast::list(conn, &scope, 500)?;
        let mut settled = 0;
        for f in &pending {
            if f.score.is_none() {
                if invest::forecast::settle(conn, &market, &code, f.id, horizon)?.is_some() {
                    settled += 1;
                }
            }
        }
        Ok(settled)
    })
    .await
}

#[tauri::command]
pub async fn invest_forecasts(
    state: State<'_, AppState>,
    scope: String,
    limit: Option<usize>,
) -> CmdResult<Vec<crate::invest::model::Forecast>> {
    let limit = limit.unwrap_or(100);
    db_task(state.invest_db.clone(), move |conn| {
        // Reading the ledger settles every prediction whose target bars have
        // arrived, so the list and the accuracy figures stay current without a
        // manual sweep (the target_date stored with each row names its day).
        invest::forecast::settle_pending(conn, &scope)?;
        invest::forecast::list(conn, &scope, limit)
    })
    .await
}

#[tauri::command]
pub async fn invest_forecast_accuracy(
    state: State<'_, AppState>,
    scope: String,
) -> CmdResult<Option<(i64, f64, f64)>> {
    db_task(state.invest_db.clone(), move |conn| {
        invest::forecast::settle_pending(conn, &scope)?;
        invest::forecast::accuracy(conn, &scope)
    })
    .await
}

// ---------------------------------------------------------------------------
// Backtest
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn invest_backtest_run(
    state: State<'_, AppState>,
    scope: String,
    market: String,
    code: String,
    strategy: String,
    fast: Option<usize>,
    slow: Option<usize>,
    start: Option<String>,
    end: Option<String>,
    initial_cash: Option<f64>,
) -> CmdResult<BacktestRun> {
    let fast = fast.unwrap_or(5);
    let slow = slow.unwrap_or(20);
    let start = start.unwrap_or_default();
    let end = end.unwrap_or_default();
    let initial_cash = initial_cash.unwrap_or(1_000_000.0);
    db_task(state.invest_db.clone(), move |conn| {
        let bars = kline::query_bars(conn, &market, &code, &start, &end, 5000)?;
        if bars.len() < 2 {
            return Err(format!(
                "NOT_ENOUGH_DATA: {} has {} bars in the window; a backtest needs at least 2",
                code,
                bars.len()
            ));
        }
        let cfg = match strategy.as_str() {
            "ma_cross" => StrategyConfig {
                kind: StrategyKind::MaCross { fast, slow },
                size_ratio: 1.0,
            },
            "skill_signal" => {
                // The settled forecasts become the position schedule.
                let forecasts = invest::forecast::list(conn, &scope, 500)?;
                let directions = forecasts
                    .iter()
                    .filter(|f| f.score.is_some())
                    .map(|f| (f.target_date.clone(), f.direction.clone()))
                    .collect();
                StrategyConfig { kind: StrategyKind::SkillSignal { directions }, size_ratio: 1.0 }
            }
            other => return Err(format!("INVALID_STRATEGY: {other} (ma_cross | skill_signal)")),
        };
        let result = backtest::run(&bars, &cfg, initial_cash, &market);
        let start_date = bars[0].ts.clone();
        let end_date = bars.last().map(|b| b.ts.clone()).unwrap_or_default();
        let trades_json = serde_json::to_string(&result.fills).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            "INSERT INTO backtests(scope, skill_version, strategy, params, start_date, end_date, metrics, equity, created_at, trades)
             VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, strftime('%s','now'), ?8)",
            rusqlite::params![
                scope,
                strategy,
                format!("{{\"fast\":{fast},\"slow\":{slow}}}"),
                start_date,
                end_date,
                serde_json::to_string(&result.metrics).unwrap_or_default(),
                serde_json::to_string(&result.equity).unwrap_or_default(),
                trades_json,
            ],
        )
        .map_err(|e| format!("DB_WRITE_FAILED: backtest: {}", e))?;
        let id = conn.last_insert_rowid();
        let run_at: Option<i64> = match conn
            .query_row("SELECT created_at FROM backtests WHERE id=?1", [id], |r| r.get(0))
        {
            Ok(ts) => Some(ts),
            Err(_) => None,
        };
        Ok(BacktestRun {
            id,
            scope,
            skill_version: None,
            params: if strategy == "ma_cross" {
                Some(serde_json::json!({ "fast": fast, "slow": slow }))
            } else {
                None
            },
            strategy,
            start_date,
            end_date,
            metrics: result.metrics,
            equity: result.equity,
            run_at,
            trades: result.fills,
        })
    })
    .await
}

#[tauri::command]
pub async fn invest_backtest_list(
    state: State<'_, AppState>,
    scope: String,
    limit: Option<usize>,
) -> CmdResult<Vec<BacktestRun>> {
    let limit = limit.unwrap_or(20);
    db_task(
        state.invest_db.clone(),
        move |conn| -> CmdResult<Vec<BacktestRun>> {
            let mut stmt = conn
            .prepare(
                "SELECT id, scope, skill_version, strategy, params, start_date, end_date, metrics, equity, created_at, trades
                 FROM backtests WHERE scope=?1 ORDER BY id DESC LIMIT ?2",
            )
            .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
            let rows = stmt
                .query_map(rusqlite::params![scope, limit.clamp(1, 100)], |r| {
                    let metrics_json: String = r.get(7)?;
                    let equity_json: String = r.get(8)?;
                    let trades_json: Option<String> = r.get(10).ok();
                    Ok(BacktestRun {
                        id: r.get(0)?,
                        scope: r.get(1)?,
                        skill_version: r.get(2)?,
                        strategy: r.get(3)?,
                        params: r.get::<_, Option<String>>(4)
                            .ok()
                            .flatten()
                            .and_then(|json| serde_json::from_str(&json).ok()),
                        start_date: r.get(5)?,
                        end_date: r.get(6)?,
                        metrics: serde_json::from_str(&metrics_json).unwrap_or_default(),
                        equity: serde_json::from_str(&equity_json).unwrap_or_default(),
                        run_at: r.get(9).ok(),
                        // Rows written before the trades column existed carry
                        // an empty ledger.
                        trades: trades_json
                            .and_then(|json| serde_json::from_str(&json).ok())
                            .unwrap_or_default(),
                    })
                })
                .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("DB_READ_FAILED: {}", e))?);
            }
            Ok(out)
        },
    )
    .await
}

/// D20: removes one backtest run from the history (the list refreshes).
#[tauri::command]
pub async fn invest_backtest_delete(state: State<'_, AppState>, id: i64) -> CmdResult<bool> {
    db_task(state.invest_db.clone(), move |conn| {
        let n = conn
            .execute("DELETE FROM backtests WHERE id=?1", rusqlite::params![id])
            .map_err(|e| format!("DB_WRITE_FAILED: backtest delete: {}", e))?;
        Ok(n > 0)
    })
    .await
}
