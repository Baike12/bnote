//! Home file commands for the agent panel.
//!
//! A coding session's transcript lives in the agent home — the vault's
//! `.bnote` — under `projects/<project>/`. The panel writes and reads those
//! files through these commands, which are the only way the frontend can touch
//! the home directory; every path is confined to it.

use super::materials::{summarize_session, SessionMeta};
use super::CmdResult;
use crate::agent::home;
use crate::state::AppState;
use std::path::{Path, PathBuf};
use tauri::State;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeWorkspace {
    /// `<agent home>/projects/<sanitized project root>`.
    pub dir: String,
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
