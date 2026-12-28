use super::*;
use crate::invest::longbridge::{self, AccountView, KlineSyncSummary, SyncSummary, WatchlistView};

/// Explicit Longbridge sync of one symbol into the local database: snapshot,
/// daily bars, fund flow, annual financials and news. Network work runs on the
/// async worker; the shared connection is locked only for the final write.
#[tauri::command]
pub async fn invest_longbridge_sync(
    state: State<'_, AppState>,
    market: String,
    code: String,
) -> CmdResult<SyncSummary> {
    longbridge::sync_symbol(&state.longbridge, &state.invest_db, &market, &code).await
}

/// On-demand incremental K-line sync for one stock (opened in the UI): full
/// five-year history on the first call, delta plus overlap repair afterwards.
#[tauri::command]
pub async fn invest_longbridge_kline_sync(
    state: State<'_, AppState>,
    market: String,
    code: String,
) -> CmdResult<KlineSyncSummary> {
    longbridge::sync_kline(&state.longbridge, &state.invest_db, &market, &code).await
}

/// The account view (assets, positions with live marks). `refresh` bypasses
/// the short in-process cache; account data is never written to the database.
#[tauri::command]
pub async fn invest_longbridge_account(
    state: State<'_, AppState>,
    refresh: Option<bool>,
) -> CmdResult<AccountView> {
    longbridge::fetch_account(&state.longbridge, refresh.unwrap_or(false)).await
}

/// The watchlist groups. `refresh` pulls them from Longbridge and replaces the
/// local mirror; without it the mirrored copy is returned (offline).
#[tauri::command]
pub async fn invest_longbridge_watchlist(
    state: State<'_, AppState>,
    refresh: Option<bool>,
) -> CmdResult<WatchlistView> {
    if refresh.unwrap_or(false) {
        let groups = longbridge::fetch_watchlist(&state.longbridge).await?;
        let now = longbridge::now_secs();
        db_task(state.invest_db.clone(), move |conn| {
            invest::watchlist::replace_mirror(conn, &groups, now)?;
            Ok(())
        })
        .await?;
    }
    db_task(state.invest_db.clone(), invest::watchlist::read_mirror).await
}
