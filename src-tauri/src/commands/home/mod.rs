//! Home file commands for the agent panel.
//!
//! The agent home is `$HOME/.bnote` (see `agent::home`). The panel and the
//! vault's content views (boards, materials, daily links) read and write files
//! under it through these commands, which are the only way the frontend touches
//! the home directory; every path is confined to it.

use super::materials::{summarize_session, SessionMeta};
use super::CmdResult;
use crate::agent::home;
use std::path::{Path, PathBuf};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeWorkspace {
    /// `<agent home>/projects/<sanitized project root>`.
    pub dir: String,
}

/// The agent home root (`$HOME/.bnote`). Available at startup, before any
/// vault is open: the frontend uses it to route global config reads.
#[tauri::command]
pub async fn agent_home_root() -> CmdResult<String> {
    Ok(home::home_dir().to_string_lossy().to_string())
}

/// Resolves (and creates) the record directory of a code project.
#[tauri::command]
pub async fn agent_home_workspace(workdir: String) -> CmdResult<HomeWorkspace> {
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = home::project_dir(&root);
        home::ensure_dir(&dir)?;
        Ok(HomeWorkspace {
            dir: dir.to_string_lossy().to_string(),
        })
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Subdirectory that holds a project's archived transcripts. Archiving is a
/// move, not a flag: the file's location is the state, so no listing path can
/// show an archived session by forgetting a filter.
const ARCHIVED_DIR: &str = "archived";

/// One project directory's session records (newest first). A missing directory
/// lists as empty: the project may simply have no sessions yet.
fn summarize_dir(dir: &Path) -> Vec<SessionMeta> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if let Some(meta) = summarize_session(&path) {
            out.push(meta);
        }
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    out
}

/// Lists the session records of a code project (newest first).
#[tauri::command]
pub async fn agent_home_sessions_list(workdir: String) -> CmdResult<Vec<SessionMeta>> {
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || Ok(summarize_dir(&home::project_dir(&root))))
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Lists the sessions the user archived out of the project's main listing.
#[tauri::command]
pub async fn agent_home_sessions_archived(workdir: String) -> CmdResult<Vec<SessionMeta>> {
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || {
        Ok(summarize_dir(&home::project_dir(&root).join(ARCHIVED_DIR)))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// A session id becomes a file name under the project directory: a separator
/// or a parent component would let the caller escape it.
fn valid_session_id(id: &str) -> CmdResult<()> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(format!("INVALID_ID: {}", id));
    }
    Ok(())
}

/// Moves one transcript between `<project>/<id>.jsonl` and
/// `<project>/archived/<id>.jsonl`. Archive and restore are the same move in
/// opposite directions, so both share one set of existence rules.
fn move_transcript(dir: &Path, id: &str, to_archived: bool) -> CmdResult<()> {
    let file = format!("{}.jsonl", home::sanitize_path(id));
    let live = dir.join(&file);
    let parked = dir.join(ARCHIVED_DIR).join(&file);
    let (from, to) = if to_archived {
        (live, parked)
    } else {
        (parked, live)
    };
    if to.exists() {
        return Err(format!("EXISTS: {}", to.display()));
    }
    if let Some(parent) = to.parent() {
        home::ensure_dir(parent)?;
    }
    match std::fs::rename(&from, &to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err(format!("NOT_FOUND: {}", from.display()))
        }
        Err(e) => Err(format!("IO_FAILED: {}", e)),
    }
}

/// Permanently deletes an archived session: the transcript and its runtime
/// directory (tool results, subagents). A live transcript is refused — the
/// archive step is what proves the user meant to remove it from the list.
fn delete_archived_transcript(dir: &Path, id: &str) -> CmdResult<()> {
    let path = dir
        .join(ARCHIVED_DIR)
        .join(format!("{}.jsonl", home::sanitize_path(id)));
    if !path.is_file() {
        return Err(format!("NOT_ARCHIVED: {}", path.display()));
    }
    std::fs::remove_file(&path).map_err(|e| format!("IO_FAILED: {}", e))?;
    let runtime = dir.join(home::sanitize_path(id));
    if runtime.is_dir() {
        std::fs::remove_dir_all(&runtime).map_err(|e| format!("IO_FAILED: {}", e))?;
    }
    Ok(())
}

/// Hides a session from the project's list; its transcript is kept.
#[tauri::command]
pub async fn agent_home_session_archive(workdir: String, id: String) -> CmdResult<()> {
    valid_session_id(&id)?;
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = home::project_dir(&root);
        home::ensure_within_home(&dir)?;
        move_transcript(&dir, &id, true)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Restores an archived session to the project's list.
#[tauri::command]
pub async fn agent_home_session_unarchive(workdir: String, id: String) -> CmdResult<()> {
    valid_session_id(&id)?;
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = home::project_dir(&root);
        home::ensure_within_home(&dir)?;
        move_transcript(&dir, &id, false)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Permanently deletes an archived session.
#[tauri::command]
pub async fn agent_home_session_delete(workdir: String, id: String) -> CmdResult<()> {
    valid_session_id(&id)?;
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = home::project_dir(&root);
        home::ensure_within_home(&dir)?;
        delete_archived_transcript(&dir, &id)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

fn confined(path: &str) -> Result<PathBuf, String> {
    let full = Path::new(path);
    if !full.is_absolute() {
        return Err(format!("INVALID_PATH: {}", path));
    }
    home::ensure_within_home(full)?;
    Ok(full.to_path_buf())
}

#[tauri::command]
pub async fn agent_home_read_file(path: String) -> CmdResult<Option<String>> {
    let full = confined(&path)?;
    tauri::async_runtime::spawn_blocking(move || match std::fs::read_to_string(&full) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("READ_FAILED: {}", e)),
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

#[tauri::command]
pub async fn agent_home_write_file(path: String, contents: String) -> CmdResult<()> {
    let full = confined(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("WRITE_FAILED: {}", e))?;
        }
        std::fs::write(&full, contents).map_err(|e| format!("WRITE_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

#[tauri::command]
pub async fn agent_home_append_file(path: String, contents: String) -> CmdResult<()> {
    let full = confined(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("WRITE_FAILED: {}", e))?;
        }
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&full)
            .map_err(|e| format!("WRITE_FAILED: {}", e))?;
        use std::io::Write as _;
        file.write_all(contents.as_bytes())
            .map_err(|e| format!("WRITE_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// One directory level under the home, in the vault tree's shape so the same
/// sidebar/tree components can render it. Absolute paths; every entry is
/// confined to the home.
#[tauri::command]
pub async fn agent_home_read_dir(path: String) -> CmdResult<Vec<super::vault::FileNode>> {
    let full = confined(&path)?;
    let root = home::home_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let mut dirs: Vec<super::vault::FileNode> = Vec::new();
        let mut files: Vec<super::vault::FileNode> = Vec::new();
        let entries = match std::fs::read_dir(&full) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("READ_FAILED: {}", e)),
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let entry_path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let rel = entry_path
                .strip_prefix(&root)
                .unwrap_or(&entry_path)
                .to_string_lossy()
                .replace('\\', "/");
            let node = super::vault::FileNode {
                name: name.clone(),
                rel_path: rel,
                kind: if file_type.is_dir() { "dir" } else { "file" }.into(),
                children: None,
            };
            if file_type.is_dir() {
                dirs.push(node);
            } else if file_type.is_file() {
                files.push(node);
            }
        }
        dirs.sort_by_key(|n| n.name.to_lowercase());
        files.sort_by_key(|n| n.name.to_lowercase());
        dirs.extend(files);
        Ok(dirs)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Creates `parent/name`, deduplicating as "name 2", "name 3", … The parent
/// must exist (callers ensure it); a missing parent is an error, not a silent
/// `mkdir -p` that could hide a wrong path.
#[tauri::command]
pub async fn agent_home_create_file(parent: String, name: String) -> CmdResult<String> {
    super::validate_name(&name)?;
    let dir = confined(&parent)?;
    tauri::async_runtime::spawn_blocking(move || {
        if !dir.is_dir() {
            return Err(format!(
                "INVALID_PATH: {} is not a directory",
                dir.display()
            ));
        }
        let mut candidate = dir.join(&name);
        let mut counter = 2;
        while candidate.exists() {
            candidate = dir.join(format!("{} {}", name, counter));
            counter += 1;
        }
        std::fs::write(&candidate, "").map_err(|e| format!("CREATE_FAILED: {}", e))?;
        Ok(candidate.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// mkdir -p for an absolute home path.
#[tauri::command]
pub async fn agent_home_ensure_dir(path: String) -> CmdResult<()> {
    let full = confined(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&full).map_err(|e| format!("CREATE_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Reads a binary home file (a PDF stored under `vaults/<key>/materials`) as
/// base64; `None` when it does not exist.
#[tauri::command]
pub async fn agent_home_read_file_base64(path: String) -> CmdResult<Option<String>> {
    use base64::Engine as _;
    let full = confined(&path)?;
    tauri::async_runtime::spawn_blocking(move || match std::fs::read(&full) {
        Ok(bytes) => Ok(Some(
            base64::engine::general_purpose::STANDARD.encode(bytes),
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("READ_FAILED: {}", e)),
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Moves a home file or folder to the system trash.
#[tauri::command]
pub async fn agent_home_trash_path(path: String) -> CmdResult<()> {
    let full = confined(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        trash::delete(&full).map_err(|e| format!("TRASH_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Writes the model-generated title back into the metadata line of a coding
/// session record (the same rewrite the vault sessions get).
#[tauri::command]
pub async fn agent_home_set_session_title(
    workdir: String,
    id: String,
    title: String,
) -> CmdResult<()> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("BAD_ARGS: title".into());
    }
    valid_session_id(&id)?;
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是目录", workdir));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = home::project_dir(&root);
        let path = dir.join(format!("{}.jsonl", id));
        home::ensure_within_home(&path)?;
        let raw = std::fs::read_to_string(&path).map_err(|e| format!("IO: {}", e))?;
        let next = super::materials::retitle_transcript(&raw, &title);
        if next == raw {
            return Ok(());
        }
        let tmp = dir.join(format!(".{}.jsonl.tmp", id));
        std::fs::write(&tmp, next).map_err(|e| format!("IO: {}", e))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("IO: {}", e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

pub(crate) mod history;
pub(crate) mod modes;
#[cfg(test)]
mod tests;
