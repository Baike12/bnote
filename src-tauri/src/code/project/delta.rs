//! Incremental tree updates from the watcher.

use super::scan::*;
use super::*;

/// Applies the paths one watcher flush collected to the cached tree and reports
/// the visible difference; `None` when every path was irrelevant (`.git`,
/// `.DS_Store`) or outside the root.
///
/// Edits made outside the app — the agent's Write/Edit, a shell command, `git
/// checkout` — are what this exists for: the tree has to follow the disk the
/// way an editor's file watcher does.
///
/// Idempotent by construction: an added path is compared against the entries
/// (a replayed event adds nothing) and a removed path drops its subtree, so a
/// delta arriving after a full rescan cannot corrupt the tree.
pub fn apply_changes(tree: &mut CodeTree, root: &Path, paths: &[PathBuf]) -> Option<CodeTreeDelta> {
    let mut delta = CodeTreeDelta {
        root: root.to_string_lossy().to_string(),
        ..Default::default()
    };
    let mut relevant = false;
    for path in paths {
        let Ok(rel_path) = path.strip_prefix(root) else {
            continue;
        };
        let rel = to_posix(rel_path);
        if rel.is_empty() {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        // The scan's exclusions (.git internals, .DS_Store) are not project
        // content, so a change under them is not a tree change.
        if name == ".DS_Store" || rel.split('/').any(|c| c == ".git") {
            continue;
        }
        relevant = true;
        // The ignore rules decide what the tree shows and searches.
        if name == ".gitignore" || name == ".ignore" {
            delta.reset = true;
            continue;
        }
        match std::fs::metadata(path) {
            Ok(meta) if meta.is_dir() => add_dir(tree, root, &rel, &mut delta.added),
            Ok(meta) => match tree.entries.iter_mut().find(|e| e.path == rel) {
                // Already in the tree: the content changed. The tree shows
                // names, not sizes, so nothing visible moved.
                Some(entry) => {
                    entry.size = meta.len();
                    entry.is_dir = false;
                    // Content changed, not the tree: the web preview reloads
                    // the page it shows; the tree has nothing to redraw.
                    if !delta.changed.contains(&rel) {
                        delta.changed.push(rel);
                    }
                }
                None => {
                    // Under an ignore-hidden directory the new file stays out
                    // of search, exactly like the files the scan marked.
                    let hidden = is_under_ignored(tree, &rel);
                    push_entry(
                        tree,
                        &mut delta.added,
                        CodeEntry {
                            path: rel.clone(),
                            name,
                            is_dir: false,
                            size: meta.len(),
                            lazy: false,
                        },
                    );
                    if hidden {
                        tree.ignored.insert(rel);
                    }
                }
            },
            // Gone from the disk: drop it together with its subtree.
            Err(_) => remove_subtree(tree, &rel, &mut delta.removed),
        }
    }
    relevant.then_some(delta)
}

/// Adds a directory that appeared on disk plus everything already inside it.
///
/// The watcher coalesces events: a directory created with its files (a `git
/// checkout`, an unpacked archive) may only report the directory itself, so
/// the subtree is scanned once here instead of trusting one event per file.
///
/// A directory the tree already knows is left alone: its children's writes
/// arrive as their own events (the watch is recursive), and re-walking it on
/// every child write would cost the whole subtree — a build touching
/// `target/debug` would re-walk tens of thousands of entries every flush.
pub(super) fn add_dir(tree: &mut CodeTree, root: &Path, rel: &str, added: &mut Vec<CodeEntry>) {
    if tree.entries.iter().any(|e| e.path == rel) {
        return;
    }
    let name = rel.rsplit('/').next().unwrap_or(rel).to_string();
    // A build creating `node_modules` under a new directory: the subtree stays
    // unscanned, exactly like the stubs the initial scan made — walking it is
    // what the lazy model exists to avoid. The path itself is hidden either
    // because an already-known ancestor is, or because the ignore rules of its
    // parent match it (`npm install` after the project opened).
    let hidden = is_under_ignored(tree, rel) || is_ignored_at(root, rel);
    push_entry(
        tree,
        added,
        CodeEntry {
            path: rel.to_string(),
            name,
            is_dir: true,
            size: 0,
            lazy: hidden,
        },
    );
    if hidden {
        tree.ignored.insert(rel.to_string());
        let stubs = add_hidden_stubs(tree, root, &[rel.to_string()]);
        added.extend(stubs);
        return;
    }
    let mut new_dirs = vec![rel.to_string()];
    for result in walk(&root.join(rel)) {
        let Ok(entry) = result else { continue };
        // Depth 0 is the directory itself, handled above.
        if entry.depth() == 0 {
            continue;
        }
        let Ok(stripped) = entry.path().strip_prefix(root) else {
            continue;
        };
        let child = to_posix(stripped);
        if tree.entries.iter().any(|e| e.path == child) {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let size = if is_dir {
            0
        } else {
            entry.metadata().map(|m| m.len()).unwrap_or(0)
        };
        push_entry(
            tree,
            added,
            CodeEntry {
                path: child.clone(),
                name: entry.file_name().to_string_lossy().to_string(),
                is_dir,
                size,
                lazy: false,
            },
        );
        if is_dir {
            new_dirs.push(child);
        }
    }
    // The walk skipped the ignored children of every directory it entered;
    // they still deserve the same one-row stub the initial scan gives them.
    added.extend(add_hidden_stubs(tree, root, &new_dirs));
}

/// Whether the ignore rules that apply to `rel`'s directory hide it.
///
/// An ignore walk rooted at a directory does not apply its parent rules to the
/// root itself, so the rule is asked from the parent: list the parent's
/// children with the ignore rules on and see whether `rel` is among them. One
/// directory listing and one ignore-file load, paid only when the watcher
/// reports a new directory.
pub(super) fn is_ignored_at(root: &Path, rel: &str) -> bool {
    let (parent, name) = match rel.rsplit_once('/') {
        Some((dir, name)) => (dir, name),
        None => ("", rel),
    };
    let base = if parent.is_empty() {
        root.to_path_buf()
    } else {
        root.join(parent)
    };
    let mut builder = ignore::WalkBuilder::new(&base);
    builder
        .hidden(false)
        .git_ignore(true)
        .ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .require_git(true)
        .follow_links(false)
        .max_depth(Some(1));
    !builder
        .build()
        .flatten()
        .any(|e| e.depth() == 1 && e.file_name().to_string_lossy() == name)
}

/// Appends an entry unless the tree is already at its entry cap.
pub(super) fn push_entry(tree: &mut CodeTree, added: &mut Vec<CodeEntry>, entry: CodeEntry) {
    if tree.entries.len() >= MAX_ENTRIES {
        tree.truncated = true;
        return;
    }
    added.push(entry.clone());
    tree.entries.push(entry);
}

pub(super) fn remove_subtree(tree: &mut CodeTree, rel: &str, removed: &mut Vec<String>) {
    let prefix = format!("{}/", rel);
    let before = tree.entries.len();
    tree.entries
        .retain(|e| e.path != rel && !e.path.starts_with(&prefix));
    tree.ignored.retain(|p| p != rel && !p.starts_with(&prefix));
    if tree.entries.len() != before {
        removed.push(rel.to_string());
    }
}

/// Whether any ancestor directory of `rel` is ignore-hidden.
pub(super) fn is_under_ignored(tree: &CodeTree, rel: &str) -> bool {
    let mut end = rel.len();
    // `/` is ASCII, so slicing at a match is always a character boundary.
    while let Some(slash) = rel[..end].rfind('/') {
        if tree.ignored.contains(&rel[..slash]) {
            return true;
        }
        end = slash;
    }
    false
}
