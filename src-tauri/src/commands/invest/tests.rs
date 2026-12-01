use super::events::invest_event_add;
use super::forecast::{invest_forecast_replay, invest_forecast_settle};
use super::market::{invest_import_data, invest_snapshot_refresh, parse_period};

use super::*;
use crate::commands::test_support;

#[test]
fn invest_commands_require_a_vault() {
    let app = test_support::app("invest-no-vault");
    let state = app.state();
    let result = db::with_conn(&state.invest_db, |conn| {
        invest::instruments::list(conn, "", false, 10)
    });
    assert!(result.is_err(), "no vault → NO_VAULT error");
}

#[test]
fn invest_commands_run_against_a_vault_db() {
    let app = test_support::app_with_vault("invest-vault");
    let vault = app.dir.join("vault");
    let state = app.state();
    state.open_invest_db(&vault).unwrap();

    let conn_guard = state.invest_db.lock().unwrap();
    let conn = conn_guard.as_ref().unwrap();
    let inst = Instrument {
        code: "600519".into(),
        market: "cn".into(),
        name: "贵州茅台".into(),
        industry: "食品饮料".into(),
        sector_code: Some("801120".into()),
        sector_sub: None,
        kind: "stock".into(),
        note: String::new(),
        watch: true,
    };
    invest::instruments::upsert(conn, &inst).unwrap();
    drop(conn_guard);

    let list = db::with_conn(&state.invest_db, |conn| {
        invest::instruments::list(conn, "", true, 10)
    })
    .unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].name, "贵州茅台");
}

/// H2: an unknown market is a command-boundary error (INVALID_MARKET),
/// not a silent cn fallback and not a network attempt.
/// Registry row "ingested-data shape drift": an OHLC-inconsistent bar is
/// a pipeline bug, not a display quirk — the command boundary rejects it
/// naming the row instead of storing it silently.
#[test]
fn import_rejects_ohlc_inconsistent_bars() {
    let app = test_support::app_with_vault("invest-invalid-bar");
    let vault = app.dir.join("vault");
    let state = app.state();
    state.open_invest_db(&vault).unwrap();

    let inst = Instrument {
        code: "600519".into(),
        market: "cn".into(),
        name: "贵州茅台".into(),
        industry: "白酒".into(),
        sector_code: None,
        sector_sub: None,
        kind: "stock".into(),
        note: String::new(),
        watch: false,
    };
    let bad_bar = Bar {
        ts: "2025-01-02".into(),
        open: 100.0,
        high: 105.0,
        low: 101.0, // above the close — physically impossible
        close: 95.0,
        volume: 1000.0,
        amount: None,
        source: "t".into(),
    };
    let result = test_support::block_on(invest_import_data(
        state,
        Some("cn".into()),
        Some(vec![inst]),
        None,
        Some(vec![bad_bar]),
        Some("600519".into()),
        None,
        None,
        None,
        None,
    ));
    let err = result.unwrap_err();
    assert!(err.starts_with("INVALID_BAR: row 1"), "{err}");
}

#[test]
fn import_rejects_an_unknown_bar_kind() {
    let app = test_support::app_with_vault("invest-invalid-kind");
    let vault = app.dir.join("vault");
    let state = app.state();
    state.open_invest_db(&vault).unwrap();
    let bar = Bar {
        ts: "2025-01-02".into(),
        open: 100.0,
        high: 105.0,
        low: 99.0,
        close: 101.0,
        volume: 1000.0,
        amount: None,
        source: "t".into(),
    };
    let result = test_support::block_on(invest_import_data(
        state,
        Some("cn".into()),
        None,
        None,
        Some(vec![bar]),
        Some("600519".into()),
        Some("weird".into()),
        None,
        None,
        None,
    ));
    let err = result.unwrap_err();
    assert!(err.starts_with("INVALID_BAR_KIND"), "{err}");
}

#[test]
fn snapshot_refresh_rejects_unknown_markets() {
    let app = test_support::app("invest-invalid-market");
    let state = app.state();
    let result = test_support::block_on(invest_snapshot_refresh(state, "jp".into(), "7203".into()));
    assert!(result.unwrap_err().starts_with("INVALID_MARKET"));
}

#[test]
fn period_parsing_rejects_unknowns() {
    assert!(parse_period(Some("1w".into())).is_ok());
    assert!(parse_period(Some("3m".into())).is_err());
}

/// A manually recorded event is the only write path that skips the ingest
/// quality gate, so its own argument checks must run before the DB: a blank
/// title or a malformed day never reaches storage.
#[test]
fn a_manual_event_validates_its_title_and_date_before_the_database() {
    let app = test_support::app("invest-event-add");

    let err = test_support::block_on(invest_event_add(
        app.state(),
        "stock:600519".into(),
        "2025-01-02".into(),
        "公告".into(),
        "   ".into(),
        None,
        None,
    ))
    .expect_err("a blank title is not an event");
    assert!(err.starts_with("INVALID_EVENT"), "{err}");

    for bad in [
        "2025-1-2",
        "2025/01/02",
        "20250102",
        "2025-01-02-01",
        // Same length and dash positions as a real day; only the digits expose it.
        "2025-0a-19",
        "abcdef-gh-i",
    ] {
        let err = test_support::block_on(invest_event_add(
            app.state(),
            "stock:600519".into(),
            bad.into(),
            "公告".into(),
            "分红方案".into(),
            None,
            None,
        ))
        .expect_err("a malformed day is rejected");
        assert!(err.starts_with("INVALID_EVENT"), "{bad}: {err}");
        assert!(err.contains("YYYY-MM-DD"), "{bad}: {err}");
    }

    // Valid arguments pass both checks and stop at the one gate that needs a
    // vault: the DB is not open in this fixture.
    let err = test_support::block_on(invest_event_add(
        app.state(),
        "stock:600519".into(),
        "2025-01-02".into(),
        "   ".into(),
        "分红方案".into(),
        None,
        None,
    ))
    .expect_err("without a vault there is no database");
    assert_eq!(err, "NO_VAULT: the invest database opens with the vault");
}

/// The replay's default `as_of` anchors to the data, not the wall clock: with
/// `horizon` bars of history left, the last date that can actually settle is
/// predicted. An explicit date that is not in the dataset is a named error
/// instead of a silent fallback.
#[test]
fn a_forecast_replay_anchors_to_the_last_settleable_bar() {
    let app = test_support::app_with_vault("invest-forecast-replay");
    let vault = app.dir.join("vault");
    let state = app.state();
    state.open_invest_db(&vault).unwrap();

    let bars: Vec<Bar> = (1..=10)
        .map(|day| Bar {
            ts: format!("2025-01-{day:02}"),
            open: 100.0 + day as f64,
            high: 101.0 + day as f64,
            low: 99.0 + day as f64,
            close: 100.0 + day as f64,
            volume: 1000.0,
            amount: None,
            source: "test".into(),
        })
        .collect();
    {
        let guard = state.invest_db.lock().unwrap();
        let conn = guard.as_ref().unwrap();
        crate::invest::kline::upsert_bars(conn, "cn", "600519", &bars).unwrap();
    }

    let forecast = test_support::block_on(invest_forecast_replay(
        state.clone(),
        "stock:600519".into(),
        "cn".into(),
        "600519".into(),
        None,
        Some(2),
    ))
    .expect("replay");
    // 10 bars, horizon 2: 10 - 2 - 1 = index 7 is the last settleable point.
    assert_eq!(forecast.as_of, "2025-01-08");
    assert_eq!(forecast.target_date, "2025-01-10");
    assert_eq!(forecast.direction, "up");
    assert!(
        forecast.score.is_some(),
        "the target bars exist, so the replay settles immediately"
    );

    // Settling again finds nothing pending: a score is never recomputed.
    let settled = test_support::block_on(invest_forecast_settle(
        state.clone(),
        "stock:600519".into(),
        "cn".into(),
        "600519".into(),
        Some(2),
    ))
    .expect("settle");
    assert_eq!(settled, 0);

    let err = test_support::block_on(invest_forecast_replay(
        state,
        "stock:600519".into(),
        "cn".into(),
        "600519".into(),
        Some("2025-02-01".into()),
        Some(2),
    ))
    .expect_err("a date outside the data cannot be replayed");
    assert!(err.starts_with("NO_DATA"), "{err}");
    assert!(err.contains("not a trading day"), "{err}");
}
