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
//! - [`ingest`] — sources.yaml parsing + the fetch→process→store pipeline
//! - [`quotes`] — quotes.yaml: pluggable quote providers (H7)
//! - [`longbridge`] — the longbridge serve data source: sync, account, live quote
//! - [`watchlist`] — the local mirror of the Longbridge watchlist
//! - [`skill`]  — per-scope SKILL.md / MEMORY.md with versioning
//! - [`forecast`] — the walk-forward replay of a skill against history
//! - [`backtest`] — the event-driven backtest engine (feed→strategy→broker)

pub mod backtest;
pub mod db;
pub mod docs;
pub mod evidence;
pub mod expression;
pub mod forecast;
pub mod indicators;
pub mod ingest;
pub mod instruments;
pub mod kline;
pub mod longbridge;
pub mod model;
pub mod ontology;
pub mod quotes;
pub mod research;
pub mod risk;
pub mod sectors;
pub mod skill;
pub mod watchlist;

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

/// Where a transcript id is safe as a file name: no separators, no parent
/// segment, and only characters `sanitize_path` leaves untouched.
pub fn valid_transcript_id(id: &str) -> bool {
    !id.is_empty()
        && !id.contains("..")
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// `<invest root>/<stocks|sectors>/<code>/sessions` — the scope's document
/// directory plus the session records that belong to it. Only stock and
/// sector scopes have a directory; portfolio and market scopes are rejected.
pub fn scope_sessions_dir(scope: &str) -> Result<std::path::PathBuf, String> {
    scope_sessions_dir_in(&root_dir(), scope)
}

pub fn scope_sessions_dir_in(
    root: &std::path::Path,
    scope: &str,
) -> Result<std::path::PathBuf, String> {
    Ok(docs::scope_dir(root, scope)?.join("sessions"))
}

/// `<scope dir>/sessions/<transcript id>.jsonl`, the one path desktop and
/// remote sessions of a scope share.
pub fn scope_session_path(scope: &str, transcript_id: &str) -> Result<std::path::PathBuf, String> {
    scope_session_path_in(&root_dir(), scope, transcript_id)
}

pub fn scope_session_path_in(
    root: &std::path::Path,
    scope: &str,
    transcript_id: &str,
) -> Result<std::path::PathBuf, String> {
    if !valid_transcript_id(transcript_id) {
        return Err(format!("INVALID_ID: {transcript_id}"));
    }
    Ok(scope_sessions_dir_in(root, scope)?.join(format!("{transcript_id}.jsonl")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn scope_session_paths_follow_the_scope_document_directory() {
        let root = Path::new("/tmp/invest-root");
        assert_eq!(
            scope_sessions_dir_in(root, "stock:600519").expect("stock"),
            root.join("stocks/600519/sessions")
        );
        assert_eq!(
            scope_session_path_in(root, "sector:801120", "abc123").expect("sector"),
            root.join("sectors/801120/sessions/abc123.jsonl")
        );
        for bad in [
            "market",
            "portfolio:main",
            "stock:",
            "stock:../x",
            "other:1",
        ] {
            assert!(
                scope_sessions_dir_in(root, bad).is_err(),
                "accepted scope {bad}"
            );
        }
    }

    #[test]
    fn transcript_ids_are_plain_file_names() {
        assert!(valid_transcript_id("s0123abcd"));
        assert!(valid_transcript_id("a-b"));
        for bad in ["", "../x", "a/b", "a\\b", "a_b", "a.jsonl"] {
            assert!(!valid_transcript_id(bad), "accepted id {bad}");
            assert!(scope_session_path_in(Path::new("/tmp/i"), "stock:600519", bad).is_err());
        }
    }
}
