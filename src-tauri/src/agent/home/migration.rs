//! The one-time move of an old `<vault>/.bnote` into the home layout.
//!
//! Kept apart from `home.rs` (which owns the path model) so each file stays
//! within the repository's length budget.

use super::*;
use std::path::{Path, PathBuf};

/// `EXDEV`: the two paths sit on different volumes, so a rename cannot work.
const EXDEV: i32 = 18;

/// Where a file the destination already has is parked instead of being lost.
const CONFLICTS_DIR: &str = ".from-vault-conflicts";

/// Entries of an old `<vault>/.bnote` that belong to that vault's content,
/// not to the agent: they land in `<home>/vaults/<key>/`.
const VAULT_STATE_ENTRIES: &[&str] = &[
    "materials",
    "projects-manager",
    "daily-links.json",
    "daily-footprints.json",
    "read-positions.json",
    "b-todo",
    "pdf-annotations",
    "web-annotations",
];

/// Legacy agent definition directories that are byte-identical to the
/// compiled-in resources; they are deleted instead of migrated.
const REDUNDANT_AGENT_DIRS: &[&str] = &["explore", "general-purpose"];

/// Moves an old `<vault>/.bnote` into the home layout, once.
///
/// The old layout kept everything beside the notes; the home is now
/// `$HOME/.bnote`, with the vault-specific content state under
/// `<home>/vaults/<sanitized vault path>/`. The relative layout inside each
/// half does not change, so a record keeps its name and the session list finds
/// it again.
///
/// Merged, not bulleted: a directory both sides have keeps the vault's entries
/// and receives the home's. A *file* both sides have is genuinely ambiguous;
/// the vault's copy wins (it is the one the app has been writing) and the
/// home's copy is parked in [`CONFLICTS_DIR`], so nothing is lost.
///
/// All-or-nothing: a failure undoes every move, because a half-moved home
/// would silently drop the rest of the history on the next launch.
pub fn migrate_from_vault(vault: &Path) -> Result<usize, String> {
    migrate_from_vault_at(&home_dir(), vault)
}

fn migrate_from_vault_at(home: &Path, vault: &Path) -> Result<usize, String> {
    let source = vault.join(".bnote");
    if !source.is_dir() {
        return Ok(0);
    }
    ensure_dir(home)?;
    let state = vault_state_dir_at(home, vault);
    clean_test_residue(home);

    // Boards used to share `projects/` with the agent's session records.
    fold_kanban_boards(&source);
    // The legacy definition copies are identical to the compiled resources.
    for name in REDUNDANT_AGENT_DIRS {
        let dir = source.join("agents").join(name);
        if dir.is_dir() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    let entries = std::fs::read_dir(&source)
        .map_err(|e| format!("READ_FAILED: {} ({e})", source.display()))?;
    let mut names: Vec<std::ffi::OsString> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name())
        .collect();
    names.sort();

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for name in &names {
        let label = name.to_string_lossy();
        let from = source.join(name);
        if label == CONFLICTS_DIR {
            // Files parked by the old migration are user data; keep them.
            let target = home.join(name);
            if let Err(error) = merge_entry(&from, &target, home, &mut moved) {
                rollback(&moved);
                return Err(error);
            }
            continue;
        }
        if label.starts_with('.') || label == "perf" {
            continue; // markers, `.DS_Store`, and the discarded performance logs
        }
        let target_root = if VAULT_STATE_ENTRIES.contains(&label.as_ref()) {
            ensure_dir(&state)?;
            &state
        } else {
            home
        };
        let to = target_root.join(name);
        if let Err(error) = merge_entry(&from, &to, target_root, &mut moved) {
            rollback(&moved);
            return Err(error);
        }
    }

    // The discard list is applied only after every move succeeded.
    let _ = std::fs::remove_dir_all(source.join("perf"));
    for name in &names {
        let label = name.to_string_lossy();
        if label.starts_with('.') && label != CONFLICTS_DIR {
            let path = source.join(name);
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(&path);
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    // The registry keys used to be `.bnote`-relative; the new identity is
    // `state/`-relative so the same PDF resolves to the same material.
    rewrite_material_registry(&state);
    let _ = std::fs::remove_dir_all(&source);
    Ok(moved.len())
}

/// Moves invest session records an earlier build wrote under the vault's
/// content state (`<state>/invest/…`) to the invest root (`<home>/invest/…`),
/// where the scope notes already live. Without it those sessions exist on disk
/// but no listing looks there, because the session commands resolve the
/// `invest/…` namespace against the home root.
///
/// Idempotent: only `.jsonl` files are moved and a record the destination
/// already has stays as is, so a retry after a partial move skips what landed.
pub fn migrate_vault_invest_sessions(state: &Path) -> Result<usize, String> {
    migrate_vault_invest_sessions_at(&home_dir(), state)
}

fn migrate_vault_invest_sessions_at(home: &Path, state: &Path) -> Result<usize, String> {
    let source = state.join("invest");
    if !source.is_dir() {
        return Ok(0);
    }
    let target_root = home.join("invest");
    let mut moved = 0usize;
    let mut stack = vec![source.clone()];
    while let Some(dir) = stack.pop() {
        let entries =
            std::fs::read_dir(&dir).map_err(|e| format!("READ_FAILED: {} ({e})", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("READ_FAILED: {} ({e})", dir.display()))?;
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(rel) = path.strip_prefix(&source) else {
                continue;
            };
            let target = target_root.join(rel);
            if target.exists() {
                continue;
            }
            if let Some(parent) = target.parent() {
                ensure_dir(parent)?;
            }
            move_entry(&path, &target)
                .map_err(|e| format!("MOVE_FAILED: {} ({e})", path.display()))?;
            moved += 1;
        }
    }
    Ok(moved)
}

/// Deletes the recorder-test residue the old un-isolated tests left in the
/// real home (`/var/folders/…/bnote-recorder-…`).
fn clean_test_residue(home: &Path) {
    let projects = home.join("projects");
    let Ok(entries) = std::fs::read_dir(&projects) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("-var-folders-") && name.contains("bnote-recorder") {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// `<vault>/.bnote/projects/*.md` were kanban boards before `projects-manager`
/// existed; move them first so they travel with the other boards.
fn fold_kanban_boards(source: &Path) {
    let old = source.join("projects");
    let new = source.join("projects-manager");
    let Ok(entries) = std::fs::read_dir(&old) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name() else {
            continue;
        };
        if !name.to_string_lossy().to_ascii_lowercase().ends_with(".md") {
            continue;
        }
        let target = new.join(name);
        if target.exists() || std::fs::create_dir_all(&new).is_err() {
            continue;
        }
        let _ = std::fs::rename(&path, &target);
    }
}

/// Moves `from` to `to`, merging directories and parking a destination the
/// source collides with. Every move is recorded for [`rollback`].
fn merge_entry(
    from: &Path,
    to: &Path,
    conflicts_root: &Path,
    moved: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), String> {
    if from.is_dir() && to.is_dir() {
        let entries = std::fs::read_dir(from)
            .map_err(|e| format!("READ_FAILED: {} ({e})", from.display()))?;
        let mut names: Vec<std::ffi::OsString> = entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name())
            .collect();
        names.sort();
        for name in names {
            merge_entry(&from.join(&name), &to.join(&name), conflicts_root, moved)?;
        }
        return Ok(());
    }
    if to.exists() {
        let parked = conflict_path(conflicts_root, to.file_name().unwrap_or_default());
        move_entry(to, &parked)
            .map_err(|e| format!("MOVE_FAILED: {} → {} ({e})", to.display(), parked.display()))?;
        moved.push((to.to_path_buf(), parked));
    }
    move_entry(from, to)
        .map_err(|e| format!("MOVE_FAILED: {} → {} ({e})", from.display(), to.display()))?;
    moved.push((to.to_path_buf(), from.to_path_buf()));
    Ok(())
}

fn rollback(moved: &[(PathBuf, PathBuf)]) {
    for (to, from) in moved.iter().rev() {
        let _ = move_entry(to, from);
    }
}

/// `<root>/.from-vault-conflicts/<name>`, with a counter when the name is taken.
fn conflict_path(root: &Path, name: &std::ffi::OsStr) -> PathBuf {
    let dir = root.join(CONFLICTS_DIR);
    let mut path = dir.join(name);
    let stem = Path::new(name);
    let mut index = 1;
    while path.exists() {
        let renamed = match (stem.file_stem(), stem.extension()) {
            (Some(base), Some(ext)) => {
                let mut base = base.to_os_string();
                base.push(format!(".{index}"));
                base.push(".");
                base.push(ext);
                base
            }
            _ => {
                let mut base = name.to_os_string();
                base.push(format!(".{index}"));
                base
            }
        };
        path = dir.join(renamed);
        index += 1;
    }
    path
}

/// Rewrites the material registry keys of the moved `materials/index.json`:
/// a PDF stored in the state directory is identified by its state-relative
/// path (`pdf:state/materials/...`), while a legacy PDF left in the vault
/// keeps its vault-relative key (`pdf:pdfs/...`).
fn rewrite_material_registry(state: &Path) {
    let path = state.join("materials").join("index.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return;
    };
    let Some(materials) = value.get_mut("materials").and_then(|v| v.as_object_mut()) else {
        return;
    };
    let mut rewritten = serde_json::Map::new();
    for (key, entry) in materials.iter() {
        let next = key
            .strip_prefix("pdf:.bnote/")
            .map(|rest| format!("pdf:state/{rest}"))
            .unwrap_or_else(|| key.clone());
        rewritten.insert(next, entry.clone());
    }
    *materials = rewritten;
    if let Ok(text) = serde_json::to_string_pretty(&value) {
        let _ = std::fs::write(&path, text);
    }
}

fn move_entry(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(error) if error.raw_os_error() == Some(EXDEV) => {
            copy_tree(from, to)?;
            remove_tree(from)
        }
        Err(error) => Err(error),
    }
}

/// Copies a file, a symlink or a whole directory (the cross-volume path of the
/// migration; a rename covers the same-volume case).
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else if meta.is_symlink() {
        std::os::unix::fs::symlink(std::fs::read_link(from)?, to)
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

fn remove_tree(from: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.is_dir() {
        std::fs::remove_dir_all(from)
    } else {
        std::fs::remove_file(from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bnote-home-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        std::fs::write(path, text).expect("write");
    }
    #[test]
    fn a_migration_routes_content_state_and_agent_state_and_removes_the_source() {
        let base = temp_dir("migrate");
        let home = base.join("home");
        let vault = base.join("vault");
        let source = vault.join(".bnote");
        write(&source.join("agent.json"), "{}");
        write(&source.join("projects/-p/s1.jsonl"), "{}\n");
        write(&source.join("materials/a.pdf"), "pdf");
        write(&source.join("projects-manager/board.md"), "- [ ] a");
        write(&source.join("daily-links.json"), "{}");
        write(&source.join(".home-v1"), "");

        let moved = migrate_from_vault_at(&home, &vault).expect("migrate");
        assert!(moved >= 5, "moved {moved}");
        assert!(home.join("agent.json").is_file());
        assert!(home.join("projects/-p/s1.jsonl").is_file());
        let state = vault_state_dir_at(&home, &vault);
        assert!(state.join("materials/a.pdf").is_file());
        assert!(state.join("projects-manager/board.md").is_file());
        assert!(state.join("daily-links.json").is_file());
        assert!(!source.exists(), "the source directory is removed");
        assert!(!vault.join(".bnote").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_discarded_entries_are_not_migrated() {
        let base = temp_dir("discard");
        let home = base.join("home");
        let vault = base.join("vault");
        let source = vault.join(".bnote");
        write(&source.join("perf/a.json"), "{}");
        write(&source.join("agents/explore/AGENT.md"), "copy");
        write(&source.join("agents/coding/settings.json"), "{}");

        migrate_from_vault_at(&home, &vault).expect("migrate");
        assert!(!home.join("perf").exists(), "perf history is discarded");
        assert!(
            !home.join("agents/explore").exists(),
            "the redundant definition copy is discarded"
        );
        assert!(home.join("agents/coding/settings.json").is_file());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_file_both_sides_have_keeps_the_vault_copy_and_parks_the_home_copy() {
        let base = temp_dir("collide");
        let home = base.join("home");
        let vault = base.join("vault");
        write(&home.join("agent.json"), "{\"old\":true}");
        write(&vault.join(".bnote/agent.json"), "{\"new\":true}");

        migrate_from_vault_at(&home, &vault).expect("migrate");
        assert_eq!(
            std::fs::read_to_string(home.join("agent.json")).expect("vault copy"),
            "{\"new\":true}"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(CONFLICTS_DIR).join("agent.json"))
                .expect("parked copy"),
            "{\"old\":true}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_directory_both_sides_have_is_merged() {
        let base = temp_dir("merge");
        let home = base.join("home");
        let vault = base.join("vault");
        write(&home.join("projects/-Users-me-proj/s2.jsonl"), "{}\n");
        write(
            &vault.join(".bnote/projects/-Users-me-proj/s1.jsonl"),
            "{}\n",
        );

        migrate_from_vault_at(&home, &vault).expect("migrate");
        assert!(home.join("projects/-Users-me-proj/s1.jsonl").exists());
        assert!(
            home.join("projects/-Users-me-proj/s2.jsonl").exists(),
            "the home's own entries stay"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_second_run_is_a_no_op() {
        let base = temp_dir("idempotent");
        let home = base.join("home");
        let vault = base.join("vault");
        write(&vault.join(".bnote/agent.json"), "{}");

        assert_eq!(migrate_from_vault_at(&home, &vault).expect("first"), 1);
        assert_eq!(migrate_from_vault_at(&home, &vault).expect("second"), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_material_registry_keys_are_rebased_to_the_state_directory() {
        let base = temp_dir("registry");
        let home = base.join("home");
        let vault = base.join("vault");
        write(
            &vault.join(".bnote/materials/index.json"),
            r#"{"materials":{"pdf:.bnote/materials/a.pdf":{"id":"a"},"pdf:pdfs/b.pdf":{"id":"b"}}}"#,
        );

        migrate_from_vault_at(&home, &vault).expect("migrate");
        let state = vault_state_dir_at(&home, &vault);
        let raw = std::fs::read_to_string(state.join("materials/index.json")).expect("registry");
        let value: serde_json::Value = serde_json::from_str(&raw).expect("json");
        let keys: Vec<&str> = value["materials"]
            .as_object()
            .expect("materials")
            .keys()
            .map(String::as_str)
            .collect();
        assert!(keys.contains(&"pdf:state/materials/a.pdf"), "{keys:?}");
        assert!(
            keys.contains(&"pdf:pdfs/b.pdf"),
            "a vault PDF keeps its key"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn recorder_test_residue_in_the_home_is_cleaned() {
        let base = temp_dir("residue");
        let home = base.join("home");
        let vault = base.join("vault");
        write(
            &home.join("projects/-var-folders-xyz-bnote-recorder-1/s.jsonl"),
            "{}",
        );
        write(&home.join("projects/-real/s.jsonl"), "{}");
        write(&vault.join(".bnote/agent.json"), "{}");

        migrate_from_vault_at(&home, &vault).expect("migrate");
        assert!(!home
            .join("projects/-var-folders-xyz-bnote-recorder-1")
            .exists());
        assert!(home.join("projects/-real/s.jsonl").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn invest_sessions_in_the_vault_state_move_to_the_invest_root_once() {
        let base = temp_dir("invest-sessions");
        let home = base.join("home");
        let state = home.join("vaults/-vault");
        write(&state.join("invest/stocks/NVDA/sessions/s1.jsonl"), "{}\n");
        write(
            &home.join("invest/stocks/NVDA/sessions/s2.jsonl"),
            "home copy\n",
        );
        // A record already at the destination wins; the source copy stays put.
        write(
            &state.join("invest/stocks/NVDA/sessions/s2.jsonl"),
            "state copy\n",
        );
        // Only .jsonl records move; anything else in the directory is not a session.
        write(&state.join("invest/stocks/NVDA/analysis.md"), "# notes");

        assert_eq!(
            migrate_vault_invest_sessions_at(&home, &state).expect("migrate"),
            1
        );
        assert_eq!(
            std::fs::read_to_string(home.join("invest/stocks/NVDA/sessions/s1.jsonl"))
                .expect("moved"),
            "{}\n"
        );
        assert_eq!(
            std::fs::read_to_string(home.join("invest/stocks/NVDA/sessions/s2.jsonl"))
                .expect("destination"),
            "home copy\n"
        );
        assert!(state.join("invest/stocks/NVDA/analysis.md").exists());
        assert_eq!(
            migrate_vault_invest_sessions_at(&home, &state).expect("second run"),
            0
        );
        let _ = std::fs::remove_dir_all(&base);
    }
}
