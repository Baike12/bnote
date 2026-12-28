use super::*;

/// The full tree, pushed once the background scan of an opened project lands.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TreeScanned {
    root: String,
    tree: CodeTree,
}

/// The git status, pushed after the project is already on screen.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusEvent {
    root: String,
    status: GitStatus,
}

/// Open a code project.
///
/// A cross-project session switch must paint the new project, not wait for a
/// full walk of its source tree and a `git status`. The command therefore
/// returns the **root level** and the repository identity, and a background
/// task finishes the walk and the status, pushing each as an event. The cache
/// is shallow until the full scan merges into it (see `scan_full_merging`),
/// so lazy rows and search still have a tree to read in the meantime.
#[tauri::command]
pub async fn code_open_project(app: AppHandle, root: String) -> CmdResult<CodeProjectInfo> {
    let root = canonical_root(&root)?;
    // A project opened in bnote joins the phone's allowlist while remote
    // access is on, so the phone lists everything the desktop has opened.
    let data_dir = app.state::<crate::state::AppState>().data_dir();
    if let Err(error) = crate::remote::settings::remember_project(&data_dir, &root) {
        eprintln!("[bnote] remember remote project failed: {error}");
    }
    // Images in the project are rendered through the asset protocol, scoped to
    // this repository (see `paths::allow_asset_dir`).
    crate::paths::allow_asset_dir(&app, &root);
    // The watcher starts before the scan that fills the cache: a change that
    // lands during the scan is then already in the scan, and one that lands
    // after it applies as a delta.
    start_tree_watcher(&app, &app.state::<AppState>(), &root)?;
    let scan_app = app.clone();
    let shallow_root = root.clone();
    let (tree, repo) = blocking(move || {
        let state = scan_app.state::<AppState>();
        let tree = scan_root_into_cache(&state, &shallow_root);
        Ok((tree, git::repo_info(&shallow_root)))
    })
    .await?;

    let full_app = app.clone();
    let full_root = root.clone();
    let event_root = root.to_string_lossy().to_string();
    tauri::async_runtime::spawn(async move {
        let scan_app = full_app.clone();
        let scan_root = full_root.clone();
        let git_root = full_root.clone();
        let finished = blocking(move || {
            let state = scan_app.state::<AppState>();
            let tree = scan_full_merging(&state, &scan_root);
            let status = git::status(&git_root).unwrap_or_default();
            Ok((tree, status))
        })
        .await;
        match finished {
            Ok((tree, status)) => {
                if let Err(error) = full_app.emit(
                    "code-tree-scanned",
                    TreeScanned {
                        root: event_root.clone(),
                        tree,
                    },
                ) {
                    eprintln!("[bnote] code-tree-scanned emit failed: {error}");
                }
                if let Err(error) = full_app.emit(
                    "code-git-status",
                    GitStatusEvent {
                        root: event_root,
                        status,
                    },
                ) {
                    eprintln!("[bnote] code-git-status emit failed: {error}");
                }
            }
            Err(error) => eprintln!("[bnote] background project scan failed: {error}"),
        }
    });

    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| root.to_string_lossy().to_string());
    Ok(CodeProjectInfo {
        root: root.to_string_lossy().to_string(),
        name,
        is_git: repo.is_repo,
        git_root: repo.root,
        branch: repo.branch,
        tree,
    })
}

/// Load one directory level for a lazy tree row.
///
/// The scan only materializes ignore-hidden directories themselves (see
/// [`project::scan`]); expanding `node_modules` asks for exactly that level.
/// The read runs before the cache lock, which the watcher shares.
#[tauri::command]
pub async fn code_list_dir(
    app: AppHandle,
    root: String,
    path: String,
) -> CmdResult<Vec<CodeEntry>> {
    let root = canonical_root(&root)?;
    let entries = blocking({
        let root = root.clone();
        let path = path.clone();
        move || project::read_dir_entries(&root, &path)
    })
    .await?;
    blocking(move || {
        let state = app.state::<AppState>();
        let key = root_key(&root);
        let mut map = state.code_trees.lock().map_err(|_| "lock poisoned")?;
        let Some(tree) = map.get_mut(&key) else {
            return Err("PROJECT_NOT_OPEN: 文件树未扫描".to_string());
        };
        Ok(project::merge_dir_entries(tree, &path, entries))
    })
    .await
}

/// Rescan the file tree (after the user edited .gitignore or created files
/// outside the app).
#[tauri::command]
pub async fn code_rescan(app: AppHandle, root: String) -> CmdResult<CodeTree> {
    let root = canonical_root(&root)?;
    blocking(move || {
        let state = app.state::<AppState>();
        Ok(scan_into_cache(&state, &root))
    })
    .await
}

/// Read a file (together with its language id).
#[tauri::command]
pub async fn code_read_file(root: String, path: String) -> CmdResult<CodeFile> {
    blocking(move || {
        let root = canonical_root(&root)?;
        let target = project::resolve_target(&root, &path)?;
        let (content, binary, size) = project::read_text(&target.abs)?;
        let language_id = lang::language_for_path(&target.abs).to_string();
        Ok(CodeFile {
            path,
            language_id,
            content,
            binary,
            size,
            external: target.external,
        })
    })
    .await
}

/// Write a file.
#[tauri::command]
pub async fn code_write_file(root: String, path: String, content: String) -> CmdResult<()> {
    blocking(move || {
        let root = canonical_root(&root)?;
        let abs = project::resolve_in(&root, &path)?;
        project::write_text(&abs, &content)
    })
    .await
}

/// Search file contents in the project (literal, case-insensitive).
#[tauri::command]
pub async fn code_search(
    app: AppHandle,
    root: String,
    query: String,
    limit: Option<usize>,
) -> CmdResult<Vec<CodeSearchHit>> {
    let root = canonical_root(&root)?;
    blocking(move || {
        let state = app.state::<AppState>();
        let tree = tree_for(&state, &root)?;
        Ok(project::search_contents(
            &root,
            &tree,
            &query,
            limit.unwrap_or(200),
        ))
    })
    .await
}

/// Fuzzy file search (for quick open): name and folder parts, relative paths.
#[tauri::command]
pub async fn code_search_files(
    app: AppHandle,
    root: String,
    query: String,
) -> CmdResult<Vec<CodeEntry>> {
    let root = canonical_root(&root)?;
    blocking(move || {
        let state = app.state::<AppState>();
        let tree = tree_for(&state, &root)?;
        let q = query.to_lowercase();
        // The ignore-hidden paths are in the tree but not searchable: node_modules
        // would otherwise take every quick-open result (`code_search` reasons the
        // same way, see `CodeTree::searchable`).
        let mut hits: Vec<(u8, &CodeEntry)> = tree
            .searchable()
            .filter(|e| !e.is_dir)
            .filter_map(|e| {
                quick_open_tier(&e.path.to_lowercase(), &e.name.to_lowercase(), &q)
                    .map(|tier| (tier, e))
            })
            .collect();
        // Match quality first, directory order as the tie-breaker.
        hits.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.path.cmp(&b.1.path)));
        hits.truncate(50);
        Ok(hits.into_iter().map(|(_, entry)| entry.clone()).collect())
    })
    .await
}

/// Quick-open match tier, mirroring the frontend `searchFilesByName`:
/// exact name > name prefix > name substring > folder+name parts
/// (`abef` → `abcd/efg.rs`) > path substring > path subsequence.
pub(super) fn quick_open_tier(path: &str, name: &str, query: &str) -> Option<u8> {
    if name == query {
        Some(0)
    } else if name.starts_with(query) {
        Some(1)
    } else if name.contains(query) {
        Some(2)
    } else {
        // The subsequence test is the cheap filter (one pass); the folder+name
        // chain scan only runs for paths that already pass it, and every chain
        // is a subsequence, so nothing is lost.
        if !fuzzy_match(path, query) {
            return None;
        }
        if path_chains(path, query) {
            Some(3)
        } else if path.contains(query) {
            Some(4)
        } else {
            Some(5)
        }
    }
}

/// Whether the query splits into contiguous parts of consecutive path
/// components, folder part first (`abef` → `abcd/efg`). Same rule as the
/// frontend's `pathChainScore`, so a truncated tree lists the same files.
pub(super) fn path_chains(path: &str, query: &str) -> bool {
    let q: Vec<char> = query.chars().collect();
    if q.is_empty() {
        return true;
    }
    let mut reachable = vec![false; q.len() + 1];
    reachable[0] = true;
    for component in path.split('/') {
        let chars: Vec<char> = component.chars().collect();
        let mut next = reachable.clone();
        for from in 0..q.len() {
            if !reachable[from] {
                continue;
            }
            for to in from + 1..=q.len() {
                // A longer contiguous part cannot occur when the shorter one does not.
                if !component_has(&chars, &q[from..to]) {
                    break;
                }
                next[to] = true;
            }
        }
        reachable = next;
    }
    reachable[q.len()]
}

/// Whether `piece` occurs contiguously in `component`.
pub(super) fn component_has(component: &[char], piece: &[char]) -> bool {
    if piece.is_empty() || piece.len() > component.len() {
        return false;
    }
    component.windows(piece.len()).any(|run| run == piece)
}

/// Subsequence match: `abc` hits `a_b_c`.
pub(super) fn fuzzy_match(text: &str, query: &str) -> bool {
    if query.is_empty() {
        return true;
    }
    let mut chars = text.chars();
    query.chars().all(|q| chars.any(|c| c == q))
}
