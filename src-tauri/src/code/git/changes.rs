//! Line stats, diffs and the index operations.

use super::*;

/// One file's line counts.
#[derive(Debug, Clone, Copy, Default)]
pub struct GitLineStat {
    pub added: u32,
    pub removed: u32,
}

/// Parses `git diff --numstat -z --find-renames`.
///
/// Records are NUL-separated `added\tremoved\tpath`; a binary file reports
/// `-` for both counts. With `-z` a rename has an **empty path field** and the
/// next two records are the old and the new path (measured against git 2.x,
/// not taken from the docs): both paths get the same counts, so a rename row
/// finds its stats whichever side it is looked up from.
pub fn parse_numstat_z(stdout: &[u8]) -> std::collections::BTreeMap<String, GitLineStat> {
    fn number(field: &[u8]) -> u32 {
        if field == b"-" {
            return 0;
        }
        String::from_utf8_lossy(field).parse().unwrap_or(0)
    }
    let records: Vec<&[u8]> = stdout
        .split(|b| *b == 0)
        .filter(|r| !r.is_empty())
        .collect();
    let mut stats = std::collections::BTreeMap::new();
    let mut index = 0;
    while index < records.len() {
        let record = records[index];
        index += 1;
        let fields: Vec<&[u8]> = record.splitn(3, |b| *b == b'\t').collect();
        if fields.len() < 3 {
            continue;
        }
        let stat = GitLineStat {
            added: number(fields[0]),
            removed: number(fields[1]),
        };
        if !fields[2].is_empty() {
            stats.insert(String::from_utf8_lossy(fields[2]).to_string(), stat);
            continue;
        }
        let old = records.get(index).copied().unwrap_or_default();
        let new = records.get(index + 1).copied().unwrap_or_default();
        index += 2;
        if new.is_empty() {
            continue;
        }
        stats.insert(String::from_utf8_lossy(new).to_string(), stat);
        if !old.is_empty() {
            stats.insert(String::from_utf8_lossy(old).to_string(), stat);
        }
    }
    stats
}

/// Files above this size (or this count) get no untracked line count: the
/// count is a nicety in the change list, never worth reading a huge tree for.
const UNTRACKED_STAT_MAX_BYTES: u64 = 256 * 1024;

/// The line count of an untracked file; 0 for a binary or an oversized file.
pub(super) fn untracked_line_count(path: &Path) -> u32 {
    let Ok(meta) = std::fs::metadata(path) else {
        return 0;
    };
    if !meta.is_file() || meta.len() > UNTRACKED_STAT_MAX_BYTES {
        return 0;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return 0;
    };
    // NUL bytes mean binary: "lines" would be meaningless.
    if bytes.contains(&0) {
        return 0;
    }
    let mut lines = bytes.iter().filter(|b| **b == b'\n').count() as u32;
    if !bytes.is_empty() && !bytes.ends_with(b"\n") {
        lines += 1;
    }
    lines
}

/// Gets the diff of one file (unified diff text).
///
/// - `staged = true`: index vs HEAD;
/// - `staged = false`: worktree vs index;
/// - the file is untracked: `git diff` yields nothing, so `--no-index` compares
///   it against the empty file, which reads as "the whole file is new".
pub fn diff(root: &Path, path: &str, staged: bool) -> Result<String, String> {
    let Some(repo) = repo_root(root) else {
        return Ok(String::new());
    };
    let tracked = is_tracked(&repo, path);
    if !tracked {
        let abs = crate::code::project::resolve_in(&repo, path)?;
        return git(
            &repo,
            &[
                "diff",
                "--no-index",
                "--no-color",
                "--",
                "/dev/null",
                &abs.to_string_lossy(),
            ],
        )
        .map(|b| String::from_utf8_lossy(&b).to_string());
    }
    let mut args: Vec<&str> = vec!["diff", "--no-color", "--unified=3"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(path);
    let stdout = git(&repo, &args)?;
    Ok(String::from_utf8_lossy(&stdout).to_string())
}

/// Whether the file is tracked by git (an untracked file has to take the
/// `--no-index` path in a diff).
pub(super) fn is_tracked(repo: &Path, path: &str) -> bool {
    Command::new("git")
        .args(["ls-files", "--error-unmatch", "--", path])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .current_dir(repo)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Stages the change (`git add`).
pub fn stage(repo: &Path, path: &str) -> Result<(), String> {
    git(repo, &["add", "--", path])?;
    Ok(())
}

/// Unstages the change (`git restore --staged`; when it was never staged it
/// falls back to `git rm --cached`).
pub fn unstage(repo: &Path, path: &str) -> Result<(), String> {
    let out = Command::new("git")
        .args(["restore", "--staged", "--", path])
        .current_dir(repo)
        .output()
        .map_err(|e| format!("GIT_FAILED: {}", e))?;
    if out.status.success() {
        return Ok(());
    }
    // Older git has no restore, fall back to rm --cached.
    git(repo, &["rm", "--cached", "--", path])?;
    Ok(())
}
