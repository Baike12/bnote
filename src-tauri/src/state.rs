use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, RwLock};

use notify::RecommendedWatcher;

use crate::agent::session::Session;
use crate::code::lsp::LspManager;
use crate::code::project::CodeTree;
use crate::term::TermManager;

/// Handle keeping a filesystem watcher alive (the vault's, the open code
/// project's); dropping it unregisters the watch and signals the debounce
/// thread to exit.
pub struct WatcherHandle {
    pub _watcher: RecommendedWatcher,
    pub stop: Arc<AtomicBool>,
}

/// Shared application state managed by Tauri.
pub struct AppState {
    /// Root of the currently opened vault (notebook folder).
    pub vault: RwLock<Option<PathBuf>>,
    /// Filesystem watcher for the vault; replaced when the vault changes.
    pub watcher: Mutex<Option<WatcherHandle>>,
    /// Filesystem watcher for the agent home (`~/.bnote`), started once at
    /// setup. It reports config and board edits made outside the app; the
    /// handle is only held, never read — dropping it would stop the watcher.
    #[allow(dead_code)]
    pub home_watcher: Mutex<Option<WatcherHandle>>,
    /// Persistent config directory (Tauri app_data_dir).
    pub data_dir: PathBuf,
    /// Live agent sessions (study mode).
    pub sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// Currently open note path (set by the frontend for agent context).
    pub current_note: Mutex<Option<String>>,
    /// Live code-project language servers (key = absolute project root path).
    pub code_lsp: Mutex<HashMap<String, Arc<LspManager>>>,
    /// Scanned code-project file trees (key = absolute project root path).
    ///
    /// Opening a project and `code_rescan` write it, search reads it — search
    /// must not walk the repository again on its own.
    pub code_trees: Mutex<HashMap<String, CodeTree>>,
    /// Filesystem watcher of the open code project; replaced when another
    /// project opens. It keeps `code_trees` in step with edits made outside the
    /// app (the agent, a shell, `git checkout`) and pushes the difference to
    /// the UI as `code-tree-changed`.
    pub code_watcher: Mutex<Option<WatcherHandle>>,
    /// Live integrated-terminal shells (the code pane's bottom drawer). Shared
    /// with agent sessions, which read, write and wait on the terminals they
    /// own.
    pub terminals: std::sync::Arc<TermManager>,
    /// Scheduled agent tasks: timing, persistence and the run sessions.
    /// Process-scoped, like the remote channel.
    pub scheduler: std::sync::Arc<crate::agent::schedule::runtime::Scheduler>,
    /// The invest mode's SQLite connection, opened when the vault opens
    /// (`set_vault`). `None` = no vault open (or the open failed). The `Arc`
    /// lets the async ingest pipeline clone the handle and drop the guard
    /// across every `.await` — network work never holds the lock.
    pub invest_db: std::sync::Arc<std::sync::Mutex<Option<rusqlite::Connection>>>,
    /// The Longbridge data source (resident `longbridge serve` + live-quote
    /// cache). Process-scoped, like the scheduler.
    pub longbridge: std::sync::Arc<crate::invest::longbridge::LongbridgeService>,
}

impl AppState {
    pub fn vault(&self) -> Option<PathBuf> {
        self.vault.read().ok().and_then(|g| g.clone())
    }

    pub fn data_dir(&self) -> PathBuf {
        self.data_dir.clone()
    }

    /// Opens (or reopens) the invest database at `<home>/invest/invest.db`.
    /// The workspace is machine-level, not vault content. Called at startup
    /// and on every `set_vault`; a failure is reported but never blocks the
    /// vault itself from opening.
    /// Callers of the connection go through `invest::db::with_conn`, the single
    /// owner of the lock discipline.
    pub fn open_invest_db(&self) -> Result<(), String> {
        self.open_invest_db_at(&crate::invest::db_path())
    }

    /// The path-taking form: the lock discipline is the same, and tests drive
    /// a failing path without touching the shared test home.
    pub(crate) fn open_invest_db_at(&self, path: &std::path::Path) -> Result<(), String> {
        let conn = crate::invest::db::open(path)?;
        let mut guard = self
            .invest_db
            .lock()
            .map_err(|_| "LOCK_FAILED: invest db mutex poisoned".to_string())?;
        *guard = Some(conn);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::commands::test_support;

    #[test]
    fn a_fresh_state_has_no_vault_and_reports_its_data_dir() {
        let fixture = test_support::app("state-fresh");
        let state = fixture.state();
        assert!(state.vault().is_none());
        assert_eq!(state.data_dir(), fixture.dir);
        assert!(state.invest_db.lock().expect("db lock").is_none());
    }

    /// The DB opens on demand and has one writer: a successful open publishes
    /// the connection, a second open replaces it, and a failed open reports the
    /// error without dropping the live one.
    #[test]
    fn opening_the_invest_db_publishes_one_connection_and_a_failure_keeps_it() {
        let fixture = test_support::app("state-invest");
        let path = fixture.dir.join("invest/invest.db");

        fixture.state().open_invest_db_at(&path).expect("open");
        assert!(fixture.state().invest_db.lock().expect("db lock").is_some());
        assert!(path.is_file());
        fixture.state().open_invest_db_at(&path).expect("reopen");

        let blocked = fixture.dir.join("blocked");
        std::fs::write(&blocked, "not a directory").expect("blocking file");
        let err = fixture
            .state()
            .open_invest_db_at(&blocked.join("invest.db"))
            .expect_err("the path cannot hold a database");
        assert!(err.starts_with("WRITE_FAILED"), "{err}");
        assert!(
            fixture.state().invest_db.lock().expect("db lock").is_some(),
            "a failed reopen must not drop the live connection"
        );
    }
}
