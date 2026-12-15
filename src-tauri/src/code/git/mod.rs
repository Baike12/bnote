//! git support: status, diff, staging.
//!
//! No git library is pulled in — the `git` binary is called directly, so the
//! git installed on the user's machine stays authoritative and behaves exactly
//! like it does in a terminal (config, credential helper and worktree need no
//! reimplementation here).
//!
//! Status parsing uses **porcelain v2**: the records are separated with `-z`,
//! so spaces, newlines and non-ASCII characters in paths need no escaping.
//! Where v2 beats v1: branch info and the upstream difference come from a
//! single call, and renames have their own record type (with the original path
//! and a similarity score).

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

/// The state of one file as git sees it.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitFileState {
    /// Path relative to the repository root.
    pub path: String,
    /// The original path of a rename (only present in the v2 `2` record).
    pub orig_path: Option<String>,
    /// Index state: `M`/`A`/`D`/`R`/`C`/`U`/`?`/`!`, empty when there is none.
    pub index: String,
    /// Worktree state: same set.
    pub worktree: String,
    /// Lines added in the worktree (vs the index); an untracked file counts
    /// its own lines, 0 for a binary or an oversized file.
    pub added: u32,
    /// Lines removed in the worktree (vs the index).
    pub removed: u32,
    /// Lines added in the index (vs HEAD).
    pub staged_added: u32,
    /// Lines removed in the index (vs HEAD).
    pub staged_removed: u32,
}

/// Overview of the repository state.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// Whether the current directory is inside a git repository.
    pub is_repo: bool,
    /// The repository root (may be an ancestor of the opened directory).
    pub root: Option<String>,
    /// The current branch; on a detached HEAD it is the short commit hash.
    pub branch: Option<String>,
    /// The name of the upstream branch.
    pub upstream: Option<String>,
    /// Number of commits ahead of the upstream.
    pub ahead: u32,
    /// Number of commits behind the upstream.
    pub behind: u32,
    pub files: Vec<GitFileState>,
}

/// The parse result of porcelain v2.
#[derive(Debug, Clone, Default)]
pub struct ParsedStatus {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFileState>,
}

/// Parses the status out of the byte stream of
/// `git status --porcelain=v2 --branch -z`.
///
/// Records are separated by NUL, so spaces and newlines in paths are safe.
/// The v2 record types:
/// - `1` ordinary change: `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
/// - `2` rename: `2 <XY> … <X><score> <path>`, **immediately followed by a NUL
///   segment holding the original path**
/// - `u` unmerged: `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
/// - `?` untracked, `!` ignored (ignored entries never reach the UI, drop them)
pub fn parse_status_v2(stdout: &[u8]) -> ParsedStatus {
    let mut out = ParsedStatus::default();
    let mut iter = stdout.split(|b| *b == 0).filter(|t| !t.is_empty());
    while let Some(tok) = iter.next() {
        if tok.starts_with(b"# ") {
            parse_header(tok, &mut out);
            continue;
        }
        match tok.first() {
            Some(b'1') => {
                let f = split_n(tok, 9);
                if f.len() < 9 {
                    continue;
                }
                let (index, worktree) = split_xy(f[1]);
                out.files.push(GitFileState {
                    path: String::from_utf8_lossy(f[8]).to_string(),
                    orig_path: None,
                    index,
                    worktree,
                    ..Default::default()
                });
            }
            Some(b'2') => {
                let f = split_n(tok, 10);
                if f.len() < 10 {
                    continue;
                }
                let (index, worktree) = split_xy(f[1]);
                // The original path of a rename is the NUL segment right after it.
                let orig = iter.next().map(|o| String::from_utf8_lossy(o).to_string());
                out.files.push(GitFileState {
                    path: String::from_utf8_lossy(f[9]).to_string(),
                    orig_path: orig,
                    index,
                    worktree,
                    ..Default::default()
                });
            }
            Some(b'u') => {
                let f = split_n(tok, 11);
                if f.len() < 11 {
                    continue;
                }
                let (index, worktree) = split_xy(f[1]);
                out.files.push(GitFileState {
                    path: String::from_utf8_lossy(f[10]).to_string(),
                    orig_path: None,
                    index,
                    worktree,
                    ..Default::default()
                });
            }
            Some(b'?') => {
                out.files.push(GitFileState {
                    path: String::from_utf8_lossy(&tok[1..]).trim_start().to_string(),
                    orig_path: None,
                    index: "?".to_string(),
                    worktree: "?".to_string(),
                    ..Default::default()
                });
            }
            // `!` means ignored: it never reaches the UI.
            _ => {}
        }
    }
    out
}

/// Header lines: `# branch.oid …` / `# branch.head …` / `# branch.upstream …` /
/// `# branch.ab +N -M`.
fn parse_header(tok: &[u8], out: &mut ParsedStatus) {
    let text = String::from_utf8_lossy(tok);
    let rest = text.trim_start_matches("# ").trim();
    if let Some(v) = rest.strip_prefix("branch.head ") {
        out.branch = Some(v.trim().to_string());
    } else if let Some(v) = rest.strip_prefix("branch.upstream ") {
        out.upstream = Some(v.trim().to_string());
    } else if let Some(v) = rest.strip_prefix("branch.ab ") {
        // Shaped like `+3 -1`.
        for part in v.split_whitespace() {
            if let Some(n) = part.strip_prefix('+') {
                out.ahead = n.parse().unwrap_or(0);
            } else if let Some(n) = part.strip_prefix('-') {
                out.behind = n.parse().unwrap_or(0);
            }
        }
    }
}

/// The two `XY` characters: the first is the index, the second the worktree.
fn split_xy(xy: &[u8]) -> (String, String) {
    let s = String::from_utf8_lossy(xy);
    let mut chars = s.chars();
    let index = chars.next().unwrap_or(' ').to_string();
    let worktree = chars.next().unwrap_or(' ').to_string();
    (index, worktree)
}

/// Splits on the first n-1 spaces and keeps the last segment verbatim (a path
/// may contain spaces).
fn split_n(tok: &[u8], n: usize) -> Vec<&[u8]> {
    let mut out = Vec::with_capacity(n);
    let mut rest = tok;
    for _ in 0..n.saturating_sub(1) {
        match rest.iter().position(|b| *b == b' ') {
            Some(i) => {
                out.push(&rest[..i]);
                rest = &rest[i + 1..];
            }
            None => break,
        }
    }
    out.push(rest);
    out
}

/// Runs git once and returns stdout. Exit code 1 is allowed (`--no-index` exits
/// with 1 when there is a difference).
fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new("git")
        .args(args)
        // A status or diff read must not rewrite `.git/index` (the stat-cache
        // refresh): the write would feed the file watcher a change the user
        // never made, and lock the index against a git command running in a
        // terminal. Commands that really stage still take their own locks.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .current_dir(root)
        .output()
        .map_err(|e| format!("GIT_FAILED: {}", e))?;
    if !out.status.success() && out.status.code() != Some(1) {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("GIT_FAILED: {}", err.trim()));
    }
    Ok(out.stdout)
}

/// Whether the directory is inside a git repository, and the repository root.
pub fn repo_root(root: &Path) -> Option<PathBuf> {
    let out = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(PathBuf::from(text))
    }
}

/// The directories holding the state a status read depends on: the worktree's
/// own git dir first, then the shared common dir (the same directory except in
/// a linked worktree, where refs live in the main repository's `.git`). Empty
/// when `root` is not inside a repository.
pub fn state_dirs(root: &Path) -> Vec<PathBuf> {
    let Some(repo) = repo_root(root) else {
        return Vec::new();
    };
    let Ok(out) = Command::new("git")
        .args(["rev-parse", "--absolute-git-dir", "--git-common-dir"])
        .current_dir(&repo)
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut dirs = Vec::new();
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let p = Path::new(line);
        let abs = if p.is_absolute() {
            p.to_path_buf()
        } else {
            repo.join(p)
        };
        let Ok(canon) = abs.canonicalize() else {
            continue;
        };
        if !dirs.contains(&canon) {
            dirs.push(canon);
        }
    }
    dirs
}

/// Whether a changed path can move the visible git status: a state file inside
/// one of `dirs`, excluding the object store (the loose objects of a commit, a
/// `gc` repack) which never changes the status by itself.
pub fn is_state_change(dirs: &[PathBuf], path: &Path) -> bool {
    dirs.iter().any(|dir| {
        path.strip_prefix(dir).is_ok_and(|rel| {
            rel.components()
                .next()
                .is_some_and(|c| c.as_os_str() != "objects")
        })
    })
}

/// The repository identity a project open needs before the status is available.
#[derive(Debug, Clone, Default)]
pub struct RepoInfo {
    pub is_repo: bool,
    pub root: Option<String>,
    pub branch: Option<String>,
}

/// Repository detection and the branch name only.
///
/// `status` also walks the index and both diff sides, which is the expensive
/// part of opening a repository; a cross-project switch paints the project
/// first and lets the full status arrive on its own thread. These two git
/// calls are the part the header cannot wait for (whether this is a
/// repository at all, and which branch is checked out).
pub fn repo_info(path: &Path) -> RepoInfo {
    let Some(repo) = repo_root(path) else {
        return RepoInfo::default();
    };
    let branch = git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|out| String::from_utf8_lossy(&out).trim().to_string())
        .filter(|name| !name.is_empty());
    RepoInfo {
        is_repo: true,
        root: Some(repo.to_string_lossy().to_string()),
        branch,
    }
}

/// Reads the repository status.
///
/// The per-file line counts come from `--numstat` (the same pair of calls the
/// git pane of ZCode makes): one against the index for the worktree side and
/// one against HEAD for the staged side. An untracked file is not in either
/// list, so its worktree count is its own line count.
pub fn status(root: &Path) -> Result<GitStatus, String> {
    let repo = repo_root(root);
    let Some(repo) = repo else {
        return Ok(GitStatus {
            is_repo: false,
            ..Default::default()
        });
    };
    let stdout = git(
        &repo,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
        ],
    )?;
    let mut parsed = parse_status_v2(&stdout);
    // A numstat failure must not lose the status: the list is still worth
    // showing without the counts, so a failed call degrades to empty stats.
    let worktree_stats = git(&repo, &["diff", "--numstat", "-z", "--find-renames", "--"])
        .map(|b| parse_numstat_z(&b))
        .unwrap_or_default();
    let staged_stats = git(
        &repo,
        &[
            "diff",
            "--cached",
            "--numstat",
            "-z",
            "--find-renames",
            "--",
        ],
    )
    .map(|b| parse_numstat_z(&b))
    .unwrap_or_default();
    for file in &mut parsed.files {
        if let Some(stat) = worktree_stats.get(&file.path) {
            file.added = stat.added;
            file.removed = stat.removed;
        } else if file.worktree == "?" {
            file.added = untracked_line_count(&repo.join(&file.path));
        }
        if let Some(stat) = staged_stats.get(&file.path) {
            file.staged_added = stat.added;
            file.staged_removed = stat.removed;
        }
    }
    Ok(GitStatus {
        is_repo: true,
        root: Some(repo.to_string_lossy().to_string()),
        branch: parsed.branch,
        upstream: parsed.upstream,
        ahead: parsed.ahead,
        behind: parsed.behind,
        files: parsed.files,
    })
}

mod changes;
mod worktree;
use changes::{parse_numstat_z, untracked_line_count};
#[cfg(test)]
mod tests;

pub use changes::{diff, stage, unstage};
pub use worktree::{
    branches, main_worktree, worktree_add, worktree_remove, worktrees, WorktreeInfo,
};
