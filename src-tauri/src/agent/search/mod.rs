//! glob / grep / ls: the coding agent's code-finding tools.
//!
//! All three walk with the `ignore` crate so `.gitignore` is respected —
//! without that, a listing in a project with `node_modules` drowns the model
//! in vendored files. The walker also never follows symlinks: a pnpm workspace
//! links `node_modules/<pkg>` back into `packages/`, and following one such
//! link turns a 4 GB tree into millions of paths. Output is capped: a tool
//! result that fills the context window is worse than a truncated one.

use std::path::{Path, PathBuf};

/// Hard cap shared by the listing tools.
const MAX_ENTRIES: usize = 500;

mod grep;
#[cfg(test)]
mod tests;

pub use grep::{grep, GrepOptions, GrepOutput};

/// Lists files matching a glob pattern under `root` (relative paths, newest
/// first, as CC's Glob sorts by modification time).
pub async fn glob(root: &Path, pattern: &str) -> Result<String, String> {
    let root = root.to_path_buf();
    let pattern = pattern.to_string();
    tokio::task::spawn_blocking(move || glob_sync(&root, &pattern))
        .await
        .map_err(|e| format!("join failed: {}", e))?
}

/// A pattern with no slash matches the file name at any depth, as rg and
/// CC's Glob do: `*.rs` must find `src/main.rs`. Without this, the model's
/// first `*.ts` returns nothing and it falls back to a shell `find`.
fn any_depth(pattern: &str) -> String {
    if pattern.contains('/') {
        pattern.to_string()
    } else {
        format!("**/{pattern}")
    }
}

fn glob_sync(root: &Path, pattern: &str) -> Result<String, String> {
    let scoped = any_depth(pattern);
    let matcher = globset::GlobBuilder::new(&scoped)
        .literal_separator(true)
        .build()
        .map_err(|e| format!("invalid glob: {}", e))?
        .compile_matcher();
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    for entry in crate::code::project::walk_for_agent(root.to_path_buf()) {
        let Ok(path) = entry else { continue };
        if !path.is_file() {
            continue;
        }
        let rel = match path.strip_prefix(root) {
            Ok(r) => r.to_string_lossy().to_string(),
            Err(_) => continue,
        };
        if matcher.is_match(&rel) || matcher.is_match(path.clone()) {
            let mtime = std::fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            files.push((PathBuf::from(rel), mtime));
        }
    }
    // Newest first: a file the user just touched is the likeliest target. The
    // cap is applied after the sort, so it drops the oldest, not a random
    // filesystem-order slice.
    files.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let truncated = files.len() > MAX_ENTRIES;
    files.truncate(MAX_ENTRIES);
    if files.is_empty() {
        return Ok(format!("(no files match {pattern})"));
    }
    let mut out = files
        .iter()
        .map(|(p, _)| p.to_string_lossy().to_string())
        .collect::<Vec<_>>();
    if truncated {
        out.push(format!(
            "…(more than {MAX_ENTRIES} entries, truncated; use a more precise pattern)"
        ));
    }
    Ok(out.join("\n"))
}

/// Lists the files under `root` (one relative path per line, sorted). It is
/// the unbounded-looking tool made bounded: the same walker as glob (hidden
/// and gitignored entries are skipped, symlinks are never followed) and the
/// same entry cap, so a monorepo lists in one directory pass instead of
/// walking every symlink spelling of its packages.
pub async fn list(root: &Path) -> Result<String, String> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || list_sync(&root))
        .await
        .map_err(|e| format!("join failed: {}", e))?
}

fn list_sync(root: &Path) -> Result<String, String> {
    if !root.is_dir() {
        return Err(format!("not a directory: {}", root.display()));
    }
    let mut files: Vec<String> = Vec::new();
    let mut truncated = false;
    for entry in crate::code::project::walk_for_agent(root.to_path_buf()) {
        let Ok(path) = entry else { continue };
        if !path.is_file() {
            continue;
        }
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        if files.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        files.push(rel.to_string_lossy().to_string());
    }
    files.sort();
    if files.is_empty() {
        return Ok(format!("(no files under {})", root.display()));
    }
    let mut out = files.join("\n");
    if truncated {
        out.push_str(&format!(
            "\n…(more than {MAX_ENTRIES} entries, truncated; narrow with path or use Glob instead)"
        ));
    }
    Ok(out)
}
