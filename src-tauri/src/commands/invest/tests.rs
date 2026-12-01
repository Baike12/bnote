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
