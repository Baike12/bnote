//! The invest mode's command surface. Every command is thin: validate inputs,
//! move the shared connection onto a blocking task through `invest::db` (short
//! lock), and call the `invest::` feature module. Errors are `String` messages
//! the UI can show (the project-wide `CmdResult` convention).

use rusqlite::Connection;
use tauri::State;

use crate::invest;
use crate::invest::backtest::{self, StrategyConfig, StrategyKind};
use crate::invest::db::{self, Db};
use crate::invest::kline::{self, Period};
use crate::invest::model::{
    BacktestRun, Bar, DocInfo, Event, Financial, FundFlowDay, GraphView, IngestRunResult,
    Instrument, QuoteSummary, SearchHit, SkillBundle, Snapshot,
};
use crate::state::AppState;

type CmdResult<T> = Result<T, String>;

/// Runs a synchronous DB closure off the async worker. The connection comes
/// from the shared handle; the lock discipline lives in `invest::db::with_conn`
/// and the guard is taken and dropped inside the blocking task, never across
/// an await.
async fn db_task<T, F>(db: Db, f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || db::with_conn(&db, f))
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

// ---------------------------------------------------------------------------
// Instruments / watchlist / details
// ---------------------------------------------------------------------------

pub(crate) mod docs;
pub(crate) mod events;
pub(crate) mod forecast;
pub(crate) mod longbridge;
pub(crate) mod market;
#[cfg(test)]
mod tests;
