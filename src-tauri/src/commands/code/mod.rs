//! Tauri commands for code projects: open a repository, read/write files,
//! search, git, and the language server.
//!
//! ## Path boundary
//!
//! Every command takes a "project root" and does all file operations inside
//! it (see [`crate::code::project::resolve_in`]). The root is opened explicitly
//! by the user (a directory picker), so it is the sandbox boundary - unlike
//! the vault, which the app manages itself.
//!
//! The project root is canonicalized once and then used as the key: the same
//! directory opened through different spellings (`/tmp/x` vs
//! `/private/tmp/x`, a trailing slash) must count as one project, otherwise
//! two language servers and two file trees would be started.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use super::CmdResult;
use crate::code::git::{self, GitStatus};
use crate::code::lang;
use crate::code::lsp::{LspManager, ServerConfig};
use crate::code::project::{self, CodeEntry, CodeFile, CodeSearchHit, CodeTree};
use crate::state::AppState;

/// Information about the opened project.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeProjectInfo {
    /// Absolute path of the project root.
    pub root: String,
    /// Directory name (the project name).
    pub name: String,
    /// Whether it is a git repository.
    pub is_git: bool,
    /// Repository root (may be an ancestor of the project root).
    pub git_root: Option<String>,
    /// Current branch.
    pub branch: Option<String>,
    /// File tree.
    pub tree: CodeTree,
}

/// The repository's own state changed (a commit, a checkout, a stage) without
/// a tracked file moving: the UI re-reads the git status.
#[derive(Clone, Serialize)]
struct GitChanged {
    root: String,
}

/// Language server state for one language.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeLspState {
    pub language: String,
    /// "running" | "stopped"
    pub state: String,
}

/// Canonicalize the project root and make sure it is a directory.
fn canonical_root(root: &str) -> Result<PathBuf, String> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return Err("PROJECT_INVALID: 路径为空".to_string());
    }
    let p = PathBuf::from(trimmed);
    let c = p
        .canonicalize()
        .map_err(|e| format!("PROJECT_INVALID: {}", e))?;
    if !c.is_dir() {
        return Err("PROJECT_INVALID: 不是目录".to_string());
    }
    Ok(c)
}

/// Key of the project root (the canonicalized string).
fn root_key(root: &Path) -> String {
    root.to_string_lossy().to_string()
}

/// Runs blocking work (tree scan, file IO, git subprocess) off the async
/// worker.
///
/// The command surface is `async`, but a repository scan, a `git status` and a
/// file read are synchronous syscalls. Running them inline occupies one of the
/// runtime's worker threads and stalls every other command queued behind it, so
/// opening a large repository would also freeze unrelated commands. The same
/// discipline is already applied in `files.rs`, `home.rs` and `vault.rs`.
async fn blocking<T, F>(work: F) -> CmdResult<T>
where
    F: FnOnce() -> CmdResult<T> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("JOIN: {e}"))?
}

/// Return the **already scanned** file tree of this project; if there is none,
/// scan once and remember it.
///
/// The file tree has exactly two writers: opening the project and "rescan".
/// Search reads this cache instead of walking the repository again - an
/// `ignore` traversal stats every directory and reads .gitignore, and search
/// arrives on every keystroke (200ms debounce), so on a large repository that
/// cost must not be paid per keystroke.
///
/// The price: the search scope is exactly the tree shown in the left pane.
/// After creating or deleting files outside the app you have to "rescan" for
/// both sides to update - they therefore always come from the same source and
/// can never contradict each other ("in the tree but not searchable").
fn tree_for(state: &AppState, root: &Path) -> Result<CodeTree, String> {
    let key = root_key(root);
    if let Ok(map) = state.code_trees.lock() {
        if let Some(tree) = map.get(&key) {
            return Ok(tree.clone());
        }
    }
    let tree = project::scan(root);
    let mut map = state.code_trees.lock().map_err(|_| "lock poisoned")?;
    map.insert(key, tree.clone());
    Ok(tree)
}

/// Scan once and write the result into the cache (used by open project / rescan).
fn scan_into_cache(state: &AppState, root: &Path) -> CodeTree {
    let tree = project::scan(root);
    if let Ok(mut map) = state.code_trees.lock() {
        map.insert(root_key(root), tree.clone());
    }
    tree
}

/// The fast half of a project open: the root level only, inserted into the
/// cache so lazy rows and search have a tree to read while the full walk runs.
fn scan_root_into_cache(state: &AppState, root: &Path) -> CodeTree {
    let tree = project::scan_root(root);
    if let Ok(mut map) = state.code_trees.lock() {
        map.insert(root_key(root), tree.clone());
    }
    tree
}

/// The slow half: scan the whole source tree and merge it into whatever the
/// cache holds by then (the user may already have expanded a lazy row). Only
/// the cache is written; the caller emits the result.
fn scan_full_merging(state: &AppState, root: &Path) -> CodeTree {
    let scanned = project::scan(root);
    let merged = match state.code_trees.lock() {
        Ok(mut map) => {
            let merged = match map.get(&root_key(root)) {
                Some(current) => project::merge_trees(current, scanned),
                None => scanned,
            };
            map.insert(root_key(root), merged.clone());
            merged
        }
        Err(_) => scanned,
    };
    merged
}

/// Watches the project root and pushes file-tree deltas to the UI.
///
/// Edits made outside the app — the agent's Write/Edit, a shell command, `git
/// checkout` — have to reach the tree, the way an editor's file watcher does;
/// the cache search reads is updated in the same step, so the two can never
/// disagree.
///
/// The same watcher also reports the repository's own state files: a commit, a
/// branch switch or a `git add` moves the diff pane without touching a tracked
/// file, and `.git` is excluded from the tree, so without this signal the
/// change list stayed on the pre-commit state until a manual refresh.
///
/// Same shape as the vault watcher: plain `notify` (recursive FSEvents
/// registration is O(1)) plus a hand-rolled 300 ms debounce. The debounce
/// thread is the only writer of the cache besides open/rescan, and it drops
/// its paths when the cache does not exist yet (the scan that fills it is
/// arriving anyway). One project is open at a time, so opening another one
/// replaces the watcher.
fn start_tree_watcher(app: &AppHandle, state: &State<'_, AppState>, root: &Path) -> CmdResult<()> {
    let mut guard = state.code_watcher.lock().map_err(|_| "lock poisoned")?;
    if let Some(old) = guard.take() {
        old.stop.store(true, Ordering::Relaxed);
        drop(old);
    }

    let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
    let mut watcher =
        notify::recommended_watcher(tx).map_err(|e| format!("WATCHER_FAILED: {}", e))?;
    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|e| format!("WATCHER_FAILED: {}", e))?;
    // A project opened in a subdirectory or in a linked worktree keeps its git
    // state outside the project root: watching it too lets a commit there reach
    // the diff pane. A failure to watch git state must not block the project.
    let git_dirs = git::state_dirs(root);
    for dir in &git_dirs {
        if dir.starts_with(root) {
            continue;
        }
        if let Err(e) = watcher.watch(dir, RecursiveMode::Recursive) {
            eprintln!("[bnote] watching git dir {} failed: {e}", dir.display());
        }
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let root = root.to_path_buf();
    let event_root = root.to_string_lossy().to_string();
    let app_handle = app.clone();

    std::thread::spawn(move || {
        let mut pending: Vec<PathBuf> = Vec::new();
        loop {
            if stop_thread.load(Ordering::Relaxed) {
                return;
            }
            // Batch events; apply once the stream stays quiet for 300 ms.
            match rx.recv_timeout(Duration::from_millis(300)) {
                Ok(Ok(event)) => {
                    // A read is not a change on disk.
                    if matches!(event.kind, notify::EventKind::Access(_)) {
                        continue;
                    }
                    pending.extend(event.paths);
                }
                Ok(Err(e)) => eprintln!("[bnote] code watch error: {e}"),
                Err(_timeout) => {
                    if pending.is_empty() {
                        continue;
                    }
                    let paths = std::mem::take(&mut pending);
                    let git_changed = paths.iter().any(|p| git::is_state_change(&git_dirs, p));
                    let delta = {
                        let state = app_handle.state::<AppState>();
                        let Ok(mut trees) = state.code_trees.lock() else {
                            continue;
                        };
                        match trees.get_mut(&root_key(&root)) {
                            Some(tree) => project::apply_changes(tree, &root, &paths),
                            // No scan yet: the next one reads the disk itself.
                            None => None,
                        }
                    };
                    if let Some(delta) = delta {
                        let _ = app_handle.emit("code-tree-changed", delta);
                    }
                    if git_changed {
                        if let Err(e) = app_handle.emit(
                            "code-git-changed",
                            GitChanged {
                                root: event_root.clone(),
                            },
                        ) {
                            eprintln!("[bnote] code-git-changed emit failed: {e}");
                        }
                    }
                }
            }
        }
    });

    *guard = Some(crate::state::WatcherHandle {
        _watcher: watcher,
        stop,
    });
    Ok(())
}

/// Get (or create) the language server manager for this project.
fn manager_for(state: &AppState, root: &PathBuf) -> Result<Arc<LspManager>, String> {
    let key = root_key(root);
    if let Ok(map) = state.code_lsp.lock() {
        if let Some(m) = map.get(&key) {
            return Ok(m.clone());
        }
    }
    let manager = Arc::new(LspManager::new(root.clone()));
    let mut map = state.code_lsp.lock().map_err(|_| "lock poisoned")?;
    // Re-check before inserting: concurrent first requests keep only one
    // manager (otherwise two server processes would start).
    Ok(match map.get(&key) {
        Some(existing) => existing.clone(),
        None => {
            map.insert(key, manager.clone());
            manager
        }
    })
}

pub(crate) mod files;
pub(crate) mod lsp;
pub(crate) mod preview;
pub(crate) mod repo;
#[cfg(test)]
mod tests;
