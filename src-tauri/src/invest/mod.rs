//! Invest mode: a local-first A-share research workspace.
//!
//! Layout of this module (one file per logical component, `commands/invest.rs`
//! is the IPC surface on top):
//! - [`db`]     — SQLite connection + schema
//! - [`model`]  — the serde structures that cross the IPC boundary
//! - [`kline`]  — daily bars: import, window query, weekly/monthly synthesis
//! - [`instruments`] — instrument master, watchlist, snapshots, fund flow,
//!   financials
//! - [`sectors`] — SW industry skeleton + sector index bars
//! - [`docs`]   — the Markdown document index + FTS5 retrieval plane
//! - [`ontology`] — entities / relations / mentions (the knowledge graph)
//! - [`indicators`] — pure technical-indicator math over daily bars
//! - [`report`] — scoped queries + compact Markdown for the invest tools
//! - [`ingest`] — sources.yaml parsing + the fetch→process→store pipeline
//! - [`quotes`] — quotes.yaml: pluggable quote providers (H7)
//! - [`skill`]  — per-scope SKILL.md / MEMORY.md with versioning
//! - [`forecast`] — the walk-forward replay of a skill against history
//! - [`backtest`] — the event-driven backtest engine (feed→strategy→broker)

pub mod backtest;
pub mod db;
pub mod docs;
pub mod forecast;
pub mod indicators;
pub mod ingest;
pub mod instruments;
pub mod kline;
pub mod model;
pub mod ontology;
pub mod quotes;
pub mod report;
pub mod sectors;
pub mod skill;

/// The SQLite file in the agent home (`~/.bnote/invest/invest.db`).
pub fn db_path() -> std::path::PathBuf {
    root_dir().join("invest.db")
}

/// The invest document root in the agent home (`~/.bnote/invest/`).
///
/// The workspace is machine-level: it is a market-data and analysis store,
/// not notebook content, so it does not move with a vault.
pub fn root_dir() -> std::path::PathBuf {
    crate::agent::home::home_dir().join("invest")
}
