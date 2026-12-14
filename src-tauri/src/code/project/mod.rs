//! Code projects: open a repository, scan the file tree, read/write files,
//! full-text search.
//!
//! ## Boundary
//!
//! Code projects usually live **outside the vault** (that is the norm:
//! ~/Code/xxx), so the vault's "the path must be inside the vault" constraint
//! does not apply. The boundary is instead set by **the one directory the user
//! explicitly opened**: the project root is the sandbox boundary — everything
//! inside it may be read and written, everything outside is rejected.
//!
//! The rejection is done by [`resolve_in`]: a relative path is first
//! normalized lexically (removing `.`/`..`), then the part that exists is
//! canonicalized (resolving symlinks), and finally `starts_with` re-checks that
//! the result is still inside the root. **A symlink pointing outside the root
//! has to be blocked too** — lexical normalization alone would miss it.
//!
//! ## Scan
//!
//! The file tree is scanned once and flattened into a "relative path → entry"
//! list that the front end folds into a tree. That way:
//! - the disk is touched once, expanding a directory costs nothing;
//! - searching file names and contents needs no second traversal;
//! - the whole folder is shown, the paths the ignore rules hide (`.venv`,
//!   `node_modules`, …) included — see [`scan`] for why they are shown but not
//!   searched.
//!
//! The scan has limits (entry count and depth); when one is hit `truncated` is
//! set and the front end is told honestly — it never pretends to have scanned
//! everything.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

/// Upper bound on the number of scanned entries: the scan stops here and sets
/// `truncated`.
///
/// The ignored subtrees no longer count against it: a project open walks the
/// source tree only and keeps one lazy row per ignore-hidden directory (see
/// [`scan`]), so the number here is the real size of a pathological repository
/// rather than its `node_modules`.
pub const MAX_ENTRIES: usize = 200_000;
/// Upper bound on the scan depth.
pub const MAX_DEPTH: usize = 32;
/// Upper bound on the size of a single file read in (2 MiB): anything larger is
/// treated as binary and never enters the editor.
pub const MAX_TEXT_BYTES: u64 = 2 * 1024 * 1024;

/// One entry of the file tree.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEntry {
    /// Path relative to the project root (posix separators).
    pub path: String,
    /// The file or directory name.
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    /// The directory is an ignore-hidden stub: its children were not scanned.
    /// Expanding it in the tree loads that one level (`code_list_dir`).
    #[serde(default)]
    pub lazy: bool,
}

/// The scan result.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CodeTree {
    pub entries: Vec<CodeEntry>,
    /// The entry limit was hit and the tree is truncated (the front end has to
    /// tell the user "the file tree is incomplete").
    pub truncated: bool,
    /// Paths the ignore rules hid (.gitignore / .ignore / the global git
    /// excludes) and their lazily loaded descendants. The hidden directories
    /// themselves stay in `entries` as `lazy` stubs — the tree shows them — but
    /// search skips them, see [`CodeTree::searchable`]. Not serialized to the
    /// front end: the UI never filters on it.
    #[serde(skip)]
    pub ignored: HashSet<String>,
}

impl CodeTree {
    /// The entries search may read.
    ///
    /// Everything except the ignore-hidden paths: the tree shows `.venv` /
    /// `node_modules` so the user can open a file in them, but a dependency
    /// directory must not push the project's own files out of the results (and
    /// reading thousands of vendored files on every keystroke is not free).
    /// The exception only ever narrows the scope, so "in the tree but not
    /// searchable" stays out of sight — the opposite (searchable but not
    /// visible) is impossible.
    pub fn searchable(&self) -> impl Iterator<Item = &CodeEntry> {
        let ignored = &self.ignored;
        self.entries
            .iter()
            .filter(move |e| !ignored.contains(&e.path))
    }
}

/// The visible difference one watcher flush made to the cached tree.
///
/// The front end never receives the whole tree again (a large source tree is
/// thousands of entries and hundreds of KB serialized): it applies this delta
/// to the entries it already has.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CodeTreeDelta {
    /// Project root the delta belongs to. Every event carries it so the front
    /// end can drop the events of a project it no longer shows (the same
    /// stale-event guard the LSP events needed).
    pub root: String,
    /// Entries that were not in the previous snapshot.
    pub added: Vec<CodeEntry>,
    /// Relative paths that no longer exist (a directory covers its subtree).
    pub removed: Vec<String>,
    /// Existing files whose content changed on disk. The tree shows names, not
    /// bytes, so these change nothing visible — the web preview uses them to
    /// reload the page it is showing (the same event the tree already gets).
    pub changed: Vec<String>,
    /// A `.gitignore` / `.ignore` changed: the ignore rules moved, so the tree
    /// has to be rebuilt from disk (`code_rescan`).
    pub reset: bool,
}

mod delta;
mod files;
mod resolve;
mod scan;
#[cfg(test)]
mod tests;

pub use delta::apply_changes;
pub use files::{read_text, search_contents, write_text};
pub use resolve::{resolve_in, resolve_target, CodeFile, CodeSearchHit};
pub use scan::{
    merge_dir_entries, merge_trees, read_dir_entries, scan, scan_root, walk_for_agent,
    walk_mentions,
};
