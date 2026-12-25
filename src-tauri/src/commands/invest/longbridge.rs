use super::*;
use crate::invest::longbridge::{self, SyncSummary};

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
