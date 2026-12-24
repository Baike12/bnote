//! The saved session records: list, summarize and retitle.

use super::*;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub id: String,
    /// Session title: the `title` of the metadata line (newer records); without
    /// it the first user message, then the assistant's first sentence, then
    /// "(empty session)".
    pub title: String,
    /// File id of the session this one was forked from (absent for a root
    /// session). Restart recovery uses it to reattach auxiliary sessions to
    /// their root session - otherwise only "the most recently updated one" is
    /// restored and the root session has no entry point.
    pub parent: Option<String>,
    /// Summary of the message an auxiliary session was forked from.
    pub based_on: Option<String>,
    /// The newest user message (single line, clipped): the session switcher
    /// shows what the user asked instead of the generated title.
    pub last_input: Option<String>,
    /// Number of prefix messages copied at fork time (the session's own
    /// messages count from that one on).
    pub fork_at: Option<u32>,
    /// `"remote"` when the backend recorded this session for a phone; absent
    /// for desktop sessions. The sidebar keeps the remote badge after the
    /// session ends, when no live overlay exists.
    pub origin: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub bytes: u64,
}

fn line_type_title(line: &str) -> Option<(String, u64, String)> {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
        let at = v.get("at").and_then(|x| x.as_u64()).unwrap_or(0);
        let ty = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        let text = v
            .get("text")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Some((ty.to_string(), at, text));
    }
    // The head window is only 16KB: when the first user message carries a few
    // MB of base64 screenshot, this line is always cut. Records are serialized
    // by the frontend in the order type -> at -> text -> images, so truncation
    // only breaks the image data that follows; the first three fields are
    // intact and can be read from the prefix.
    let ty = prefix_string_field(line, "type")?;
    let at = prefix_u64_field(line, "at").unwrap_or(0);
    let text = prefix_string_field(line, "text").unwrap_or_default();
    Some((ty, at, text))
}

/// Start of the value after `"key"` (skipping the colon and whitespace).
fn prefix_field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{}\"", key);
    let start = line.find(&needle)? + needle.len();
    line[start..]
        .trim_start()
        .strip_prefix(':')
        .map(|r| r.trim_start())
}

/** Reads the value of `"key":"..."`; None when truncated (no closing quote). */
fn prefix_string_field(line: &str, key: &str) -> Option<String> {
    let rest = prefix_field(line, key)?.strip_prefix('"')?;
    let mut escaped = false;
    for (i, c) in rest.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match c {
            '\\' => escaped = true,
            '"' => return serde_json::from_str(&format!("\"{}\"", &rest[..i])).ok(),
            _ => {}
        }
    }
    None
}

fn prefix_u64_field(line: &str, key: &str) -> Option<u64> {
    let rest = prefix_field(line, key)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// The fields the session list needs from the metadata line
/// (`{"type":"meta","title":...}`).
#[derive(Default, Clone)]
struct MetaLine {
    title: String,
    parent: Option<String>,
    based_on: Option<String>,
    fork_at: Option<u32>,
    origin: Option<String>,
}

fn meta_line(line: &str) -> Option<MetaLine> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    if v.get("type").and_then(|x| x.as_str()) != Some("meta") {
        return None;
    }
    let text = |key: &str| {
        v.get(key)
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    Some(MetaLine {
        title: text("title").unwrap_or_default(),
        parent: text("parent"),
        based_on: text("basedOn"),
        fork_at: v
            .get("forkAt")
            .and_then(|x| x.as_u64())
            .map(|n| n.min(u32::MAX as u64) as u32),
        origin: text("origin"),
    })
}

/// Read a slice of the head and one of the tail (sessions reach tens of MB and
/// are never read whole): the title and creation time live in the head, the
/// last timestamp in the tail. Middle lines never take part in the list.
fn read_head_tail(path: &Path, head_len: usize, tail_len: usize) -> Option<(String, String)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let head_n = head_len.min(len as usize);
    let mut head = vec![0u8; head_n];
    file.read_exact(&mut head).ok()?;
    if len == 0 {
        return Some((String::new(), String::new()));
    }
    let tail_n = tail_len.min(len as usize);
    file.seek(SeekFrom::Start(len.saturating_sub(tail_n as u64)))
        .ok()?;
    let mut tail = vec![0u8; tail_n];
    file.read_exact(&mut tail).ok()?;
    Some((
        String::from_utf8_lossy(&head).to_string(),
        String::from_utf8_lossy(&tail).to_string(),
    ))
}

/// One transcript line already cut to its head window: the user's input text
/// (single line, clipped) or the image placeholder for an image-only message.
fn user_input_line(line: &[u8]) -> Option<String> {
    let raw = String::from_utf8_lossy(line);
    let line = raw.trim();
    if line.is_empty() {
        return None;
    }
    let (ty, _, text) = line_type_title(line)?;
    if ty != "user" {
        return None;
    }
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if !compact.is_empty() {
        let mut out = String::new();
        let mut chars = compact.chars();
        for _ in 0..200 {
            let Some(c) = chars.next() else {
                return Some(out);
            };
            out.push(c);
        }
        if chars.next().is_some() {
            out.push('…');
        }
        return Some(out);
    }
    let images = match serde_json::from_str::<serde_json::Value>(line) {
        Ok(v) => v
            .get("images")
            .and_then(|x| x.as_array())
            .is_some_and(|a| !a.is_empty()),
        // A record with a huge screenshot is cut before the JSON closes; the
        // serialized field still shows an image object right after `text`.
        Err(_) => prefix_field(line, "images").is_some_and(|rest| rest.starts_with("[{")),
    };
    images.then(|| "[图片]".to_string())
}

/// The newest user message's text in a session record.
///
/// The list reads every record of a project, so the file is walked backwards
/// from the end in blocks and the first `type: "user"` line wins. A line that
/// crosses a block boundary is stitched only from its head side: `type`,
/// `text` and `images` sit at the very front of a record line, so a long
/// assistant round or a base64 screenshot after them never has to be held
/// whole.
fn last_user_input(path: &Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    const BLOCK: usize = 64 * 1024;
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u8; BLOCK];
    let mut pos = len;
    // The head so far of a line whose start is in an earlier block. Only the
    // first BLOCK bytes matter: this is the line's prefix.
    let mut pending: Vec<u8> = Vec::new();
    while pos > 0 {
        let start = pos.saturating_sub(BLOCK as u64);
        let n = (pos - start) as usize;
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(&mut buf[..n]).ok()?;
        let block = &buf[..n];
        let newlines: Vec<usize> = block
            .iter()
            .enumerate()
            .filter(|(_, b)| **b == b'\n')
            .map(|(i, _)| i)
            .collect();
        if newlines.is_empty() {
            let mut joined = Vec::with_capacity(n + pending.len());
            joined.extend_from_slice(block);
            joined.extend_from_slice(&pending);
            joined.truncate(BLOCK);
            pending = joined;
            pos = start;
            continue;
        }
        // Newest first: the line after the last newline joins the pending
        // tail from the blocks already read.
        let last = newlines[newlines.len() - 1];
        let mut line = Vec::with_capacity(block.len() - last - 1 + pending.len());
        line.extend_from_slice(&block[last + 1..]);
        line.extend_from_slice(&pending);
        line.truncate(BLOCK);
        if let Some(text) = user_input_line(&line) {
            return Some(text);
        }
        for pair in newlines.windows(2).rev() {
            if let Some(text) = user_input_line(&block[pair[0] + 1..pair[1]]) {
                return Some(text);
            }
        }
        let first = &block[..newlines[0]];
        if start == 0 {
            return user_input_line(first);
        }
        // The bytes before the first newline are this block's tail of a line
        // whose head lies further back; keep the earliest BLOCK bytes we have.
        pending.clear();
        pending.extend_from_slice(first);
        pending.truncate(BLOCK);
        pos = start;
    }
    if pending.is_empty() {
        None
    } else {
        user_input_line(&pending)
    }
}

pub(crate) fn summarize_session(path: &Path) -> Option<SessionMeta> {
    let bytes = std::fs::metadata(path).ok()?.len();
    if bytes == 0 {
        return None;
    }
    let (head, tail) = read_head_tail(path, 16 * 1024, 8 * 1024)?;
    let last_input = last_user_input(path);
    let mut first_at = 0u64;
    let mut meta = MetaLine::default();
    let mut title = String::new();
    let mut first_assistant = String::new();
    for line in head.lines() {
        if meta.title.is_empty() {
            if let Some(m) = meta_line(line) {
                // Keep scanning the next line while the title is empty (a
                // broken record); the parent/child fields are still kept.
                if meta.parent.is_none() {
                    meta.parent = m.parent.clone();
                }
                if meta.based_on.is_none() {
                    meta.based_on = m.based_on.clone();
                }
                if meta.fork_at.is_none() {
                    meta.fork_at = m.fork_at;
                }
                if !m.title.is_empty() {
                    meta.title = m.title;
                }
                continue;
            }
        }
        let Some((ty, at, text)) = line_type_title(line) else {
            continue;
        };
        if first_at == 0 {
            first_at = at;
        }
        if title.is_empty() && ty == "user" && !text.is_empty() {
            title = text.clone();
        }
        if first_assistant.is_empty() && ty == "assistant" && !text.is_empty() {
            first_assistant = text;
        }
        if !title.is_empty() && !first_assistant.is_empty() && first_at > 0 {
            // The head only needs scanning until the title; the timestamp
            // comes from the tail.
            break;
        }
    }
    // The tail may start mid-line: parse line by line and take the last one
    // that yields a timestamp.
    let mut last_at = 0u64;
    for line in tail.lines().skip(1) {
        if let Some((_, at, _)) = line_type_title(line) {
            last_at = last_at.max(at);
        }
    }
    // The title prefers the metadata line (the first user message, written when
    // the session was created), then the user's first sentence, then the
    // assistant's first sentence. The metadata line is tiny and always at the
    // very front of the file, so it is unaffected by the head window cutting
    // into a first message that carries a large image.
    let title = if !meta.title.is_empty() {
        meta.title.clone()
    } else if title.is_empty() {
        first_assistant
    } else {
        title
    };
    let title: String = title.replace(['\r', '\n'], " ").chars().take(80).collect();
    let updated = std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(last_at);
    Some(SessionMeta {
        id: path.file_stem()?.to_string_lossy().to_string(),
        title: if title.is_empty() {
            "(空会话)".to_string()
        } else {
            title
        },
        parent: meta.parent,
        based_on: meta.based_on,
        last_input,
        fork_at: meta.fork_at,
        origin: meta.origin,
        created_at: first_at,
        updated_at: updated.max(last_at),
        bytes,
    })
}

/// The allowed `rel_dir` namespaces and the root each hangs under.
///
/// Study materials live in this vault's content state; creative and invest
/// records live in the agent home (`~/.bnote/creative`, `~/.bnote/invest/…`,
/// beside the invest scope notes, see `invest::docs`). `rel_dir` keeps its top
/// directory in the path, so the root is always the directory *above* it:
/// resolving invest against `~/.bnote/invest` would look in
/// `~/.bnote/invest/invest/…` and find nothing.
fn session_root(vault: &Path, parts: &[&str], rel_dir: &str) -> Result<PathBuf, String> {
    match parts.first() {
        Some(&MATERIALS_DIR) => Ok(state_root(vault)),
        Some(&"creative") | Some(&"invest") => Ok(crate::agent::home::home_dir()),
        _ => Err(format!("INVALID_DIR: {}", rel_dir)),
    }
}

/// Every session record directly under `dir`, newest first. Shared with the
/// remote invest RPC, which resolves the scope directory itself.
pub(crate) fn summarize_sessions_dir(dir: &Path) -> Vec<SessionMeta> {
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

/// List the sessions saved under one material (newest first). The directory
/// comes from `study_material_ensure`; `materials/...` (this vault's content
/// state), `creative` and `invest/...` (the agent home) are accepted.
#[tauri::command]
pub async fn study_sessions_list(
    state: State<'_, AppState>,
    rel_dir: String,
) -> CmdResult<Vec<SessionMeta>> {
    let vault = require_vault(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parts: Vec<&str> = rel_dir.split('/').filter(|p| !p.is_empty()).collect();
        if parts.iter().any(|p| *p == ".." || *p == ".") {
            return Err(format!("INVALID_DIR: {}", rel_dir));
        }
        let root = session_root(&vault, &parts, &rel_dir)?;
        let dir = root.join(&rel_dir).join("sessions");
        ensure_within(&root, &dir)?;
        Ok(summarize_sessions_dir(&dir))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Replace the metadata title on the first line of a transcript (after the
/// model generated a title).
///
/// The metadata line must stay on the first line: the list only reads the first
/// 16KB of the file, so a title moved further down would be invisible. For
/// legacy records whose first line is not a meta line (no metadata line at
/// all), one is prepended.
pub(crate) fn retitle_transcript(raw: &str, title: &str) -> String {
    let (first, rest) = match raw.split_once('\n') {
        Some((head, tail)) => (head, tail),
        None => (raw, ""),
    };
    let existing = serde_json::from_str::<serde_json::Value>(first.trim())
        .ok()
        .filter(|v| v.get("type").and_then(|x| x.as_str()) == Some("meta"));
    let (line, body) = match existing {
        Some(mut v) => {
            v["title"] = serde_json::Value::String(title.to_string());
            v["titleSource"] = serde_json::Value::String("llm".to_string());
            (v, rest)
        }
        // Legacy record without a metadata line: the new meta goes first, the
        // original text follows unchanged.
        None => (
            serde_json::json!({"type": "meta", "at": 0, "title": title, "titleSource": "llm"}),
            raw,
        ),
    };
    let mut out = String::new();
    out.push_str(&line.to_string());
    out.push('\n');
    out.push_str(body);
    out
}

/// Write a session title back into the transcript file (called after the model
/// generated a title).
///
/// Only the first-line metadata changes, every other byte is kept as is; the
/// new content goes to a temp file and is renamed, so a crash mid-write never
/// leaves a truncated record behind.
#[tauri::command]
pub async fn study_session_set_title(
    state: State<'_, AppState>,
    rel_dir: String,
    id: String,
    title: String,
) -> CmdResult<()> {
    let vault = require_vault(&state)?;
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("BAD_ARGS: title".into());
    }
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(format!("INVALID_ID: {}", id));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let parts: Vec<&str> = rel_dir.split('/').filter(|p| !p.is_empty()).collect();
        if parts.iter().any(|p| *p == ".." || *p == ".") {
            return Err(format!("INVALID_DIR: {}", rel_dir));
        }
        let root = session_root(&vault, &parts, &rel_dir)?;
        let dir = root.join(&rel_dir).join("sessions");
        ensure_within(&root, &dir)?;
        let path = dir.join(format!("{}.jsonl", id));
        ensure_within(&root, &path)?;
        let raw = std::fs::read_to_string(&path).map_err(|e| format!("IO: {}", e))?;
        let next = retitle_transcript(&raw, &title);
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

#[cfg(test)]
mod tests {
    use super::*;

    /// The root sits above the `rel_dir` namespace: materials in the vault's
    /// content state, creative and invest in the agent home. Resolving invest
    /// against the invest root put a second `invest/` into the path and hid
    /// every record from the list.
    #[test]
    fn session_roots_sit_above_the_rel_dir_namespace() {
        let vault = Path::new("/vault");
        let home = crate::agent::home::home_dir();
        assert_eq!(
            session_root(vault, &[MATERIALS_DIR, "pdfs", "a"], "materials/pdfs/a").unwrap(),
            state_root(vault)
        );
        assert_eq!(
            session_root(vault, &["creative"], "creative").unwrap(),
            home
        );
        assert_eq!(
            session_root(vault, &["invest", "stocks", "NVDA"], "invest/stocks/NVDA").unwrap(),
            home
        );
        assert!(session_root(vault, &["other"], "other").is_err());
    }
}
