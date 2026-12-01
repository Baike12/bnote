use super::*;

#[tauri::command]
pub async fn invest_list_instruments(
    state: State<'_, AppState>,
    query: Option<String>,
    watch_only: Option<bool>,
    limit: Option<usize>,
) -> CmdResult<Vec<Instrument>> {
    let query = query.unwrap_or_default();
    let watch_only = watch_only.unwrap_or(false);
    let limit = limit.unwrap_or(200);
    db_task(state.invest_db.clone(), move |conn| {
        invest::instruments::list(conn, &query, watch_only, limit)
    })
    .await
}

#[tauri::command]
pub async fn invest_set_watch(
    state: State<'_, AppState>,
    market: String,
    code: String,
    watch: bool,
) -> CmdResult<bool> {
    db_task(state.invest_db.clone(), move |conn| {
        invest::instruments::set_watch(conn, &market, &code, watch)
    })
    .await
}

#[tauri::command]
pub async fn invest_kline_query(
    state: State<'_, AppState>,
    market: String,
    code: String,
    from: Option<String>,
    to: Option<String>,
    limit: Option<usize>,
    period: Option<String>,
) -> CmdResult<Vec<Bar>> {
    let from = from.unwrap_or_default();
    let to = to.unwrap_or_default();
    let limit = limit.unwrap_or(500);
    let period = parse_period(period)?;
    db_task(state.invest_db.clone(), move |conn| {
        let daily = kline::query_bars(conn, &market, &code, &from, &to, limit)?;
        Ok(match period {
            Period::Day => daily,
            other => kline::resample(&daily, other),
        })
    })
    .await
}

pub(super) fn parse_period(period: Option<String>) -> CmdResult<Period> {
    Ok(match period.as_deref().unwrap_or("1d") {
        "1d" | "day" => Period::Day,
        "1w" | "week" => Period::Week,
        "1M" | "month" => Period::Month,
        other => return Err(format!("INVALID_PERIOD: {other} (expected 1d / 1w / 1M)")),
    })
}

/// The explicit import path (`invest_kline_import`): upserts bars into the
/// local store. The read path never fetches — this is the only way bars get
/// in besides the snapshot/fund-flow fetchers.
#[tauri::command]
pub async fn invest_kline_import(
    state: State<'_, AppState>,
    market: String,
    code: String,
    bars: Vec<Bar>,
) -> CmdResult<usize> {
    db_task(state.invest_db.clone(), move |conn| {
        kline::upsert_bars(conn, &market, &code, &bars)
    })
    .await
}

#[tauri::command]
pub async fn invest_snapshot(
    state: State<'_, AppState>,
    market: String,
    code: String,
) -> CmdResult<Option<Snapshot>> {
    db_task(state.invest_db.clone(), move |conn| {
        invest::instruments::get_snapshot(conn, &market, &code)
    })
    .await
}

/// E23: the whole list's quote summary (price/prev_close per code) in one
/// query — the left column's price and change columns read from it. H1:
/// `market` is optional — absent means every market (the list is pan-market).
#[tauri::command]
pub async fn invest_quote_overview(
    state: State<'_, AppState>,
    market: Option<String>,
) -> CmdResult<Vec<QuoteSummary>> {
    db_task(state.invest_db.clone(), move |conn| {
        invest::instruments::quote_overview(conn, market.as_deref())
    })
    .await
}

/// A live snapshot refresh: fetch the Tencent quote endpoint (best effort),
/// store it, return the stored snapshot. Falls back to the stored one when
/// the network is unavailable — the UI stays usable offline. H1: the market
/// selects the quote endpoint (cn / hk / us); an unknown market is an error,
/// not a silent cn fallback.
#[tauri::command]
pub async fn invest_snapshot_refresh(
    state: State<'_, AppState>,
    market: String,
    code: String,
) -> CmdResult<Option<Snapshot>> {
    if !matches!(market.as_str(), "cn" | "hk" | "us") {
        return Err(format!("INVALID_MARKET: {market} (expected cn / hk / us)"));
    }
    // H7: the provider is configuration (quotes.yaml); a missing or broken
    // file falls back to the built-in Tencent set — a refresh never fails on
    // config alone.
    let vault = state.vault();
    let config = invest::quotes::read_config(vault.as_deref());
    // Fetch without the lock (lock discipline).
    let fetched = invest::ingest::fetch_quote_snapshot(&config, &market, &code).await;
    db_task(state.invest_db.clone(), move |conn| {
        if let Some(snap) = &fetched {
            invest::instruments::upsert_snapshot(conn, snap)?;
        }
        invest::instruments::get_snapshot(conn, &market, &code)
    })
    .await
}

#[tauri::command]
pub async fn invest_fund_flow(
    state: State<'_, AppState>,
    market: String,
    code: String,
    limit: Option<usize>,
) -> CmdResult<Vec<FundFlowDay>> {
    let limit = limit.unwrap_or(10);
    db_task(state.invest_db.clone(), move |conn| {
        invest::instruments::fund_flow(conn, &market, &code, limit)
    })
    .await
}

#[tauri::command]
pub async fn invest_financials(
    state: State<'_, AppState>,
    market: String,
    code: String,
    limit: Option<usize>,
) -> CmdResult<Vec<Financial>> {
    let limit = limit.unwrap_or(8);
    db_task(state.invest_db.clone(), move |conn| {
        invest::instruments::financials(conn, &market, &code, limit)
    })
    .await
}

#[tauri::command]
pub async fn invest_import_data(
    state: State<'_, AppState>,
    market: Option<String>,
    instruments: Option<Vec<Instrument>>,
    sectors: Option<Vec<crate::invest::model::Sector>>,
    bars: Option<Vec<Bar>>,
    code: Option<String>,
    bar_kind: Option<String>,
    financials: Option<Vec<Financial>>,
    fund_flow: Option<Vec<FundFlowDay>>,
    snapshot: Option<Snapshot>,
) -> CmdResult<serde_json::Value> {
    let market = market.unwrap_or_else(|| "cn".to_string());
    // B11: sector index bars land in their own table (the sector chart reads
    // from it); anything else defaults to the stock K-line table.
    let bar_kind = bar_kind.unwrap_or_else(|| "stock".to_string());
    db_task(state.invest_db.clone(), move |conn| {
        let mut counts = serde_json::Map::new();
        if let Some(list) = &instruments {
            let mut n = 0usize;
            for inst in list {
                if invest::instruments::upsert(conn, inst)? {
                    n += 1;
                }
            }
            counts.insert("instruments".into(), serde_json::json!(n));
        }
        // B11: the sector skeleton rides the same import path — without it
        // the sector view is an empty table forever.
        if let Some(list) = &sectors {
            let mut n = 0usize;
            for sector in list {
                invest::sectors::upsert(conn, sector)?;
                n += 1;
            }
            counts.insert("sectors".into(), serde_json::json!(n));
        }
        // H1: the market of a code is the instrument master's fact, not the
        // payload's default — an hk instrument's bars/financials must land
        // under (hk, code) even though the `market` argument defaults to cn.
        // The master rows of THIS payload win; the fall-back stays the
        // explicit `market` argument (a data-only import for an already
        // listed instrument).
        let market_of = |conn: &Connection, code: &str| -> Result<String, String> {
            invest::instruments::market_for(conn, instruments.as_deref(), code, &market)
        };
        if let (Some(code_of), Some(list)) = (&code, &bars) {
            // The quality gate (blind test Q-P0-2/3): an OHLC-inconsistent bar
            // is a data pipeline bug, not a display quirk — reject the import
            // with the offending row named instead of storing it silently.
            for (i, bar) in list.iter().enumerate() {
                let bad = bar.close <= 0.0
                    || bar.open <= 0.0
                    || bar.high < bar.open.max(bar.close)
                    || bar.low > bar.open.min(bar.close)
                    || bar.low <= 0.0;
                if bad {
                    return Err(format!(
                        "INVALID_BAR: row {} of {}: OHLC inconsistent (o={} h={} l={} c={})",
                        i + 1,
                        code_of,
                        bar.open,
                        bar.high,
                        bar.low,
                        bar.close
                    ));
                }
            }
            let stored = match bar_kind.as_str() {
                "sector" => invest::sectors::upsert_bars(conn, code_of, list)?,
                "stock" => {
                    let m = market_of(conn, code_of)?;
                    invest::kline::upsert_bars(conn, &m, code_of, list)?
                }
                other => {
                    return Err(format!(
                        "INVALID_BAR_KIND: {other} (expected stock / sector)"
                    ))
                }
            };
            counts.insert("bars".into(), serde_json::json!(stored));
        }
        if let (Some(code_of), Some(list)) = (&code, &financials) {
            let m = market_of(conn, code_of)?;
            for f in list {
                invest::instruments::upsert_financial(conn, &m, code_of, f)?;
            }
            counts.insert("financials".into(), serde_json::json!(list.len()));
        }
        if let (Some(code_of), Some(list)) = (&code, &fund_flow) {
            let m = market_of(conn, code_of)?;
            for day in list {
                invest::instruments::upsert_fund_flow_day(conn, &m, code_of, day)?;
            }
            counts.insert("fund_flow".into(), serde_json::json!(list.len()));
        }
        if let Some(snap) = &snapshot {
            invest::instruments::upsert_snapshot(conn, snap)?;
            counts.insert("snapshot".into(), serde_json::json!(1));
        }
        Ok(serde_json::Value::Object(counts))
    })
    .await
}

// ---------------------------------------------------------------------------
// Sectors
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn invest_list_sectors(
    state: State<'_, AppState>,
) -> CmdResult<Vec<crate::invest::model::Sector>> {
    db_task(state.invest_db.clone(), invest::sectors::list).await
}

#[tauri::command]
pub async fn invest_sector_bars(
    state: State<'_, AppState>,
    code: String,
    from: Option<String>,
    to: Option<String>,
    limit: Option<usize>,
    period: Option<String>,
) -> CmdResult<Vec<Bar>> {
    let from = from.unwrap_or_default();
    let to = to.unwrap_or_default();
    let limit = limit.unwrap_or(500);
    let period = parse_period(period)?;
    db_task(state.invest_db.clone(), move |conn| {
        invest::sectors::query_bars(conn, &code, &from, &to, limit, period)
    })
    .await
}

#[tauri::command]
pub async fn invest_sector_members(
    state: State<'_, AppState>,
    code: String,
) -> CmdResult<Vec<Instrument>> {
    db_task(state.invest_db.clone(), move |conn| {
        invest::sectors::members(conn, &code)
    })
    .await
}

// ---------------------------------------------------------------------------
// Documents (the scope's Markdown corpus)
// ---------------------------------------------------------------------------
