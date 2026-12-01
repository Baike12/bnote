//! The workspace scan and the lazy directory reads.

use super::delta::*;
use super::*;

/// Scans the project root and produces the flattened entry list.
///
/// The tree shows **the whole folder**: dot files (`.gitignore`, `.github`),
/// and the ignore-hidden directories (`.venv`, `__pycache__`, `node_modules`)
/// as collapsible rows. A Python project's `.venv` is part of what the user
/// opened; leaving it out reads as "the app cannot see my project". Only
/// `.git` (the repository's internal structure, never project content) and
/// `.DS_Store` (system noise) are excluded.
///
/// **One walk**, respecting the ignore rules, plus a direct-children listing
/// per scanned directory to find the ignored siblings it skipped. The walk is
/// what a project open costs, and walking the hidden subtrees was 99% of it:
/// the bnote repository is 1,381 source entries but 207,160 entries with
/// `node_modules` and `src-tauri/target` (2.1 s of walking, 38 MB over IPC and
/// 1.2 s folding the tree in the UI). The ignored directories therefore enter
/// the tree as `lazy` stubs — one row each, children loaded by
/// [`read_dir_entries`] when the row is expanded — marked in `ignored` so
/// [`CodeTree::searchable`] skips what is below them.
///
/// Symlinks are not followed (they could form cycles).
pub fn scan(root: &Path) -> CodeTree {
    let mut tree = CodeTree::default();
    let mut known: HashSet<String> = HashSet::new();
    // Every directory the walk entered, the root included: the stub pass reads
    // each one's direct children to find the ignored siblings.
    let mut walked: Vec<String> = vec![String::new()];
    for result in walk(root) {
        let Some((entry, rel)) = entry_of(root, result) else {
            continue;
        };
        if tree.entries.len() >= MAX_ENTRIES {
            tree.truncated = true;
            break;
        }
        if entry.is_dir {
            walked.push(rel.clone());
        }
        known.insert(rel.clone());
        tree.entries.push(entry);
    }
    // A truncated walk did not see every directory, so "missing from `known`"
    // would report present children as ignored. The next rescan adds stubs.
    if !tree.truncated {
        add_hidden_stubs(&mut tree, root, &walked);
    }
    tree
}

/// One `ignore` traversal.
pub(super) fn walk(root: &Path) -> ignore::Walk {
    let mut builder = ignore::WalkBuilder::new(root);
    builder
        // Hidden files are wanted (`.github`, `.vscode`, `.venv` are all
        // useful); `.git` is excluded separately.
        .hidden(false)
        .git_ignore(true)
        .ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        // The gitignore rules only apply inside a real git repository.
        .require_git(true)
        .follow_links(false)
        .max_depth(Some(MAX_DEPTH));
    builder.filter_entry(|entry| {
        let name = entry.file_name().to_string_lossy();
        !(name == ".git" || name == ".DS_Store")
    });
    builder.build()
}

/// Adds one `lazy` entry for every ignore-hidden child of the given
/// directories.
///
/// The ignore walk skips those children entirely; reading the directory's
/// direct entries is what recovers their names without descending into them.
/// A directory that is missing from the tree there is hidden (the walk reports
/// every visible child, a truncated one excepted), so the row can be created
/// without re-implementing gitignore matching.
pub(super) fn add_hidden_stubs(
    tree: &mut CodeTree,
    root: &Path,
    dirs: &[String],
) -> Vec<CodeEntry> {
    let mut out = Vec::new();
    let mut known: HashSet<String> = tree.entries.iter().map(|e| e.path.clone()).collect();
    for dir in dirs {
        let abs = if dir.is_empty() {
            root.to_path_buf()
        } else {
            root.join(dir)
        };
        let Ok(read) = std::fs::read_dir(&abs) else {
            continue;
        };
        for item in read.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if name == ".DS_Store" || name == ".git" {
                continue;
            }
            let child = if dir.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", dir, name)
            };
            if known.contains(&child) {
                continue;
            }
            let Ok(kind) = item.file_type() else {
                continue;
            };
            if tree.entries.len() >= MAX_ENTRIES {
                tree.truncated = true;
                return out;
            }
            let is_dir = kind.is_dir();
            let size = if is_dir {
                0
            } else {
                item.metadata().map(|m| m.len()).unwrap_or(0)
            };
            known.insert(child.clone());
            tree.ignored.insert(child.clone());
            let entry = CodeEntry {
                path: child,
                name,
                is_dir,
                size,
                lazy: is_dir,
            };
            tree.entries.push(entry.clone());
            out.push(entry);
        }
    }
    out
}

/// Reads one directory level (no lock held, no cache touched).
///
/// `rel` is project-relative and confined by [`resolve_in`]; `.git` and
/// `.DS_Store` are not project content and stay out.
pub fn read_dir_entries(root: &Path, rel: &str) -> Result<Vec<CodeEntry>, String> {
    let abs = resolve_in(root, rel)?;
    if !abs.is_dir() {
        return Err(format!("NOT_DIR: {}", rel));
    }
    let read = std::fs::read_dir(&abs).map_err(|e| format!("READ_DIR: {}", e))?;
    let dir = rel.trim_end_matches('/');
    let mut out = Vec::new();
    for item in read.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name == ".DS_Store" || name == ".git" {
            continue;
        }
        let Ok(kind) = item.file_type() else {
            continue;
        };
        let is_dir = kind.is_dir();
        let size = if is_dir {
            0
        } else {
            item.metadata().map(|m| m.len()).unwrap_or(0)
        };
        out.push(CodeEntry {
            path: format!("{}/{}", dir, name),
            name,
            is_dir,
            size,
            lazy: false,
        });
    }
    Ok(out)
}

/// Merges one directory's loaded children into the tree and returns the ones
/// that were new.
///
/// Everything below an ignore-hidden directory is hidden too: the rows still
/// show, search skips them, and a child directory is itself a lazy stub until
/// it is expanded.
pub fn merge_dir_entries(
    tree: &mut CodeTree,
    rel: &str,
    entries: Vec<CodeEntry>,
) -> Vec<CodeEntry> {
    let hidden = tree.ignored.contains(rel) || is_under_ignored(tree, rel);
    let mut out = Vec::new();
    for mut entry in entries {
        if tree.entries.iter().any(|e| e.path == entry.path) {
            continue;
        }
        if tree.entries.len() >= MAX_ENTRIES {
            tree.truncated = true;
            break;
        }
        if hidden {
            tree.ignored.insert(entry.path.clone());
            entry.lazy = entry.is_dir;
        }
        tree.entries.push(entry.clone());
        out.push(entry);
    }
    out
}

/// The on-demand half of the scan's lazy stubs: expanding `node_modules`
/// reads that one level (`read_dir_entries`) and merges it
/// (`merge_dir_entries`) instead of walking the subtree.

/// Traversal for the agent's glob/grep tools. Differs from the file-tree walk
/// on purpose: ignore rules apply **even without git** (`require_git(false)` —
/// `node_modules` must stay hidden in a non-git folder too), there is no depth
/// cap (output is capped by the tools themselves, not by the traversal), and
/// the caller receives plain paths.
pub fn walk_for_agent(root: PathBuf) -> impl Iterator<Item = Result<PathBuf, ignore::Error>> {
    let mut builder = ignore::WalkBuilder::new(root);
    builder
        .hidden(true)
        .git_ignore(true)
        .ignore(true)
        .git_global(false)
        .git_exclude(true)
        .parents(true)
        .require_git(false)
        .follow_links(false);
    builder.filter_entry(|entry| {
        let name = entry.file_name().to_string_lossy();
        !(name == ".git" || name == ".DS_Store")
    });
    builder.build().map(|r| r.map(|e| e.into_path()))
}

/// One walk result → (entry, relative posix path). The root itself and
/// unreadable entries are skipped.
pub(super) fn entry_of(
    root: &Path,
    result: Result<ignore::DirEntry, ignore::Error>,
) -> Option<(CodeEntry, String)> {
    let entry = result.ok()?;
    if entry.depth() == 0 {
        return None; // the root itself is not an entry
    }
    let rel = to_posix(entry.path().strip_prefix(root).ok()?);
    let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
    let size = if is_dir {
        0
    } else {
        entry.metadata().map(|m| m.len()).unwrap_or(0)
    };
    let name = entry.file_name().to_string_lossy().to_string();
    Some((
        CodeEntry {
            path: rel.clone(),
            name,
            is_dir,
            size,
            lazy: false,
        },
        rel,
    ))
}

/// Relative path → posix separators (Windows uses backslashes, the front end
/// expects `/`).
pub(super) fn to_posix(p: &Path) -> String {
    p.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}
