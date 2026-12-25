//! The transcript writer for remotely driven sessions.
//!
//! A local session's record is written by the desktop frontend
//! (`transcriptWriter.ts`). Once a phone sends to a session, ownership moves
//! here exactly once (`origin_changed`): the backend appends the user line, one
//! assistant line per provider round, model switches and reset markers. The
//! desktop stops writing the same file, so lines can never interleave.

use std::io::Write;
use std::sync::Mutex;

use serde::Serialize;

use crate::agent::session::Session;
use crate::agent::types::Content;

/// One global lock is enough: transcript appends are rare (a few per second at
/// most) and must not interleave across a turn task and an RPC task.
static APPEND: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
struct MetaLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    at: u64,
    title: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<crate::agent::models::SessionModelConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<&'static str>,
}

#[derive(Serialize)]
struct UserLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    at: u64,
    text: &'a str,
}

#[derive(Serialize)]
struct ToolLine<'a> {
    id: &'a str,
    name: &'a str,
    input: &'a serde_json::Value,
    output: &'a str,
    ok: bool,
    #[serde(rename = "diffStats", skip_serializing_if = "Option::is_none")]
    diff_stats: Option<&'a crate::agent::types::DiffStats>,
}

#[derive(Serialize)]
struct AssistantLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    at: u64,
    text: &'a str,
    #[serde(skip_serializing_if = "String::is_empty")]
    thinking: String,
    #[serde(rename = "thinkingSignature", skip_serializing_if = "String::is_empty")]
    thinking_signature: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tools: Vec<ToolLine<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
}

#[derive(Serialize)]
struct ModelLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    at: u64,
    model: &'a crate::agent::models::SessionModelConfig,
}

#[derive(Serialize)]
struct ResetLine {
    #[serde(rename = "type")]
    kind: &'static str,
    at: u64,
    #[serde(rename = "checkpointId")]
    checkpoint_id: String,
}

/// A compaction boundary: the summary the model continues from, the history
/// length before and after it, who asked, and the replacement history.
///
/// `history` is what makes the compaction survive a restart: a restore takes
/// the newest compact line's history as its base and replays only the record
/// lines after it. Without it the restore replayed the whole pre-compaction
/// transcript and the first request overflowed.
#[derive(Serialize)]
struct CompactLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    at: u64,
    auto: bool,
    before: usize,
    after: usize,
    summary: &'a str,
    #[serde(skip_serializing_if = "slice_is_empty")]
    history: &'a [crate::agent::types::ChatItem],
}

fn slice_is_empty<T>(items: &[T]) -> bool {
    items.is_empty()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn owns(session: &Session) -> bool {
    session.origin() == crate::remote::Origin::Remote && !session.is_subagent()
}

fn title_of(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    let mut out: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        out.push('…');
    }
    out
}

/// Appends one JSON line, creating the directory. Returns the error to the
/// caller so a disk failure reaches the audit log rather than vanishing.
fn append(session: &Session, line: String) -> Result<(), String> {
    let path = session
        .transcript_path()
        .ok_or_else(|| "NO_TRANSCRIPT: the session has no agent home".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("WRITE_FAILED: {} ({e})", parent.display()))?;
    }
    let _guard = APPEND.lock().unwrap_or_else(|e| e.into_inner());
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("WRITE_FAILED: {} ({e})", path.display()))?;
    file.write_all(line.as_bytes())
        .map_err(|e| format!("WRITE_FAILED: {} ({e})", path.display()))
}

/// Writes the metadata line when the record is empty (a restored record keeps
/// its own meta and must not gain a second one).
fn ensure_meta(session: &Session, title: &str) -> Result<(), String> {
    let path = session
        .transcript_path()
        .ok_or_else(|| "NO_TRANSCRIPT: the session has no agent home".to_string())?;
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 0 {
            return Ok(());
        }
    }
    let line = MetaLine {
        kind: "meta",
        at: now_ms(),
        title,
        model: Some(session.model_snapshot()),
        origin: Some("remote"),
    };
    let text = serde_json::to_string(&line).map_err(|e| e.to_string())? + "\n";
    append(session, text)
}

pub fn record_user(session: &Session, text: &str) {
    if !owns(session) {
        return;
    }
    let title = title_of(text);
    if let Err(e) = ensure_meta(session, &title) {
        eprintln!("[bnote] remote transcript meta: {e}");
        return;
    }
    let line = UserLine {
        kind: "user",
        at: now_ms(),
        text,
    };
    if let Ok(text) = serde_json::to_string(&line) {
        if let Err(e) = append(session, text + "\n") {
            eprintln!("[bnote] remote transcript user: {e}");
        }
    }
}

/// One provider round: text, thinking, and that round's tool calls with their
/// outputs. `results` are the tool-result blocks appended to the history.
pub fn record_round(session: &Session, blocks: &[Content], results: &[Content]) {
    if !owns(session) {
        return;
    }
    let mut text = String::new();
    let mut thinking = String::new();
    let mut signature = String::new();
    let mut tools = Vec::new();
    for block in blocks {
        match block {
            Content::Text { text: t } => text.push_str(t),
            Content::Thinking {
                text: t,
                signature: s,
                ..
            } => {
                if !thinking.is_empty() {
                    thinking.push('\n');
                }
                thinking.push_str(t);
                if !s.is_empty() {
                    signature = s.clone();
                }
            }
            Content::ToolUse {
                id, name, input, ..
            } => {
                let result = results.iter().find_map(|r| match r {
                    Content::ToolResult {
                        tool_use_id,
                        content,
                        is_error,
                        diff_stats,
                        ..
                    } if tool_use_id == id => Some((content, *is_error, diff_stats.as_ref())),
                    _ => None,
                });
                tools.push(ToolLine {
                    id,
                    name,
                    input,
                    output: result.map(|(c, _, _)| c.as_str()).unwrap_or(""),
                    ok: !result.map(|(_, err, _)| err).unwrap_or(true),
                    diff_stats: result.and_then(|(_, _, stats)| stats),
                });
            }
            _ => {}
        }
    }
    if text.is_empty() && thinking.is_empty() && tools.is_empty() {
        return;
    }
    let line = AssistantLine {
        kind: "assistant",
        at: now_ms(),
        text: &text,
        thinking,
        thinking_signature: signature,
        tools,
        error: None,
    };
    if let Ok(text) = serde_json::to_string(&line) {
        let _ = ensure_meta(session, "");
        if let Err(e) = append(session, text + "\n") {
            eprintln!("[bnote] remote transcript round: {e}");
        }
    }
}

/// A turn that ended in an error or an abort still gets a line, so reopening
/// the conversation shows that the round failed instead of silently ending.
pub fn record_error(session: &Session, message: &str) {
    if !owns(session) {
        return;
    }
    let line = AssistantLine {
        kind: "assistant",
        at: now_ms(),
        text: "",
        thinking: String::new(),
        thinking_signature: String::new(),
        tools: Vec::new(),
        error: Some(message),
    };
    if let Ok(text) = serde_json::to_string(&line) {
        let _ = ensure_meta(session, "");
        if let Err(e) = append(session, text + "\n") {
            eprintln!("[bnote] remote transcript error: {e}");
        }
    }
}

pub fn record_model(session: &Session) {
    if !owns(session) {
        return;
    }
    let model = session.model_snapshot();
    let line = ModelLine {
        kind: "model",
        at: now_ms(),
        model: &model,
    };
    if let Ok(text) = serde_json::to_string(&line) {
        if let Err(e) = append(session, text + "\n") {
            eprintln!("[bnote] remote transcript model: {e}");
        }
    }
}

/// Records a compaction boundary. A local desktop writes the same line from
/// the `compact_end` event; only the origin's writer is ever active, so the
/// record never gets it twice.
pub fn record_compact(
    session: &Session,
    auto: bool,
    before: usize,
    after: usize,
    summary: &str,
    history: &[crate::agent::types::ChatItem],
) {
    if !owns(session) {
        return;
    }
    let line = CompactLine {
        kind: "compact",
        at: now_ms(),
        auto,
        before,
        after,
        summary,
        history,
    };
    if let Ok(text) = serde_json::to_string(&line) {
        if let Err(e) = append(session, text + "\n") {
            eprintln!("[bnote] remote transcript compact: {e}");
        }
    }
}

/// Marks a checkpoint rollback in the record. The parser ignores unknown line
/// types, so older desktops still restore the conversation.
pub fn record_reset(session: &Session, checkpoint_id: &str) {
    if !owns(session) {
        return;
    }
    let line = ResetLine {
        kind: "reset",
        at: now_ms(),
        checkpoint_id: checkpoint_id.to_string(),
    };
    if let Ok(text) = serde_json::to_string(&line) {
        if let Err(e) = append(session, text + "\n") {
            eprintln!("[bnote] remote transcript reset: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::cancel::Abort;
    use crate::agent::file_state::FileStateCache;
    use crate::agent::jobs::JobRegistry;
    use crate::agent::models::{ModelSelection, ResolvedModel};
    use crate::agent::session::{create_session, SessionMode, SessionSeed};
    use crate::agent::shell::ShellCwd;
    use crate::agent::skills::SkillRegistry;
    use crate::agent::tools::ToolContext;
    use crate::agent::types::AgentEvent;
    use crate::agent::types::ChatItem;
    use crate::remote::Origin;
    use serde_json::json;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        // Session transcripts resolve under the agent home; point it at the
        // test tree so a run can never write into the user's real `~/.bnote`.
        let _home = crate::commands::test_support::test_home();
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "bnote-recorder-{tag}-{}-{unique}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// A real session with a working directory, so `transcript_path` resolves
    /// into the temp tree instead of the user's agent home.
    fn session(id: &str, workdir: &Path) -> Session {
        let resolved = ResolvedModel {
            provider_id: "test".into(),
            provider_name: "test".into(),
            model_id: "test".into(),
            model_name: "test".into(),
            protocol: "anthropic".into(),
            base_url: "http://127.0.0.1:9".into(),
            api_key: String::new(),
            model: "test-model".into(),
            max_tokens: 1,
            context_window: 1_000,
            vision: false,
            thinking_level: "off".into(),
            patch: json!({}),
            off_patch: json!({}),
        };
        let def = crate::agent::defs::definition("coding").expect("coding definition");
        create_session(SessionSeed {
            id: id.into(),
            mode: SessionMode::Coding,
            def: Arc::new(def),
            vault_name: "test".into(),
            current_note: None,
            mcp_names: Vec::new(),
            skills: crate::agent::skills::SkillCatalog::from_registry(SkillRegistry {
                skills: Vec::new(),
            }),
            mcp: Arc::new(crate::agent::mcp::McpManager::empty()),
            provider: Arc::new(crate::agent::provider::Provider::from_resolved(&resolved)),
            selection: ModelSelection {
                provider_id: "test".into(),
                model_id: "test".into(),
                thinking: String::new(),
            },
            ctx: Arc::new(ToolContext {
                vault: None,
                data_dir: workdir.to_path_buf(),
                study_content: Arc::new(std::sync::RwLock::new(None)),
                abort: Abort::new(),
                app: None,
                preview_seq: std::sync::atomic::AtomicU64::new(0),
                workdir: Some(workdir.to_path_buf()),
                shell: Arc::new(ShellCwd::new()),
                jobs: JobRegistry::memory(),
                terminals: None,
                read_paths: std::sync::Mutex::new(Vec::new()),
                files: Arc::new(FileStateCache::new()),
                vision: std::sync::atomic::AtomicBool::new(false),
                extra_roots: Vec::new(),
                invest_scope: None,
                invest_db: None,
                invest_evidence: None,
                longbridge: None,
                computer_use: None,
            }),
            app: None,
            context_window: 1_000,
            permission_mode: None,
            task_list_id: Some(id.into()),
            log_requests: false,
            mode_root: None,
            subagent_concurrency: 1,
        })
    }

    fn transcript(session: &Session) -> Vec<serde_json::Value> {
        let path = session.transcript_path().expect("transcript path");
        let text = std::fs::read_to_string(&path).expect("transcript file");
        text.lines()
            .map(|line| serde_json::from_str(line).expect("one JSON object per line"))
            .collect()
    }

    #[test]
    fn a_compact_line_carries_the_replacement_history() {
        let dir = temp_dir("compact");
        let session = session("recorder-compact", &dir);
        session.take_remote_origin();
        let history = vec![
            ChatItem::user_text("summary of the older rounds"),
            ChatItem::user_message("the newest prompt", &[]),
        ];
        record_compact(&session, true, 42, 2, "the summary", &history);
        let lines = transcript(&session);
        let line = lines.last().expect("compact line");
        assert_eq!(line["type"], "compact");
        assert_eq!(line["auto"], true);
        assert_eq!(line["before"], 42);
        assert_eq!(line["after"], 2);
        assert_eq!(line["summary"], "the summary");
        // One JSON array of model items, each in the ChatItem shape the
        // frontend's AgentChatItem mirrors.
        let parsed: Vec<ChatItem> =
            serde_json::from_value(line["history"].clone()).expect("history round-trips");
        assert_eq!(parsed, history);
        assert_eq!(line["history"][0]["type"], "message");
        assert_eq!(line["history"][0]["role"], "user");
    }

    #[test]
    fn a_local_session_never_writes_the_remote_record() {
        let dir = temp_dir("local");
        let session = session("recorder-local", &dir);
        assert_eq!(session.origin(), Origin::Local);
        record_user(&session, "hello");
        record_round(
            &session,
            &[Content::Text {
                text: "done".into(),
            }],
            &[],
        );
        record_model(&session);
        record_reset(&session, "cp-0");
        let path = session.transcript_path().expect("transcript path");
        assert!(
            !path.exists(),
            "the desktop owns a local transcript; the backend must not write it"
        );
    }

    #[test]
    fn taking_remote_origin_is_idempotent_and_writes_one_meta_line() {
        let dir = temp_dir("remote");
        let session = session("recorder-remote", &dir);
        let mut events = session.events.subscribe();
        assert!(session.take_remote_origin(), "the first claim wins");
        assert!(
            !session.take_remote_origin(),
            "a second claim must not re-announce ownership"
        );
        let record = events.try_recv().expect("origin changed event");
        assert!(
            matches!(&record.event, AgentEvent::OriginChanged { origin } if origin == "remote"),
            "{:?}",
            record.event
        );
        assert!(
            events.try_recv().is_err(),
            "ownership is announced exactly once"
        );

        record_user(&session, "  First line\nsecond line");
        record_user(&session, "again");
        let lines = transcript(&session);
        assert_eq!(lines.len(), 3, "meta + two user lines: {lines:?}");
        assert_eq!(lines[0]["type"], "meta");
        assert_eq!(lines[0]["origin"], "remote");
        assert_eq!(lines[0]["title"], "First line");
        assert_eq!(lines[1]["type"], "user");
        assert_eq!(lines[1]["text"], "  First line\nsecond line");
        assert_eq!(lines[2]["type"], "user");
    }

    #[test]
    fn a_round_records_text_thinking_and_tool_pairing() {
        let dir = temp_dir("round");
        let session = session("recorder-round", &dir);
        session.take_remote_origin();
        record_round(
            &session,
            &[
                Content::Thinking {
                    text: "why".into(),
                    signature: "sig".into(),
                    redacted: None,
                },
                Content::Text {
                    text: "answer".into(),
                },
                Content::ToolUse {
                    id: "t1".into(),
                    name: "Read".into(),
                    input: json!({"file_path": "a.md"}),
                    input_error: None,
                },
                Content::ToolUse {
                    id: "t2".into(),
                    name: "Edit".into(),
                    input: json!({}),
                    input_error: None,
                },
            ],
            &[
                Content::ToolResult {
                    tool_use_id: "t1".into(),
                    content: "file body".into(),
                    is_error: false,
                    images: Vec::new(),
                    diff: Vec::new(),
                    diff_stats: None,
                },
                Content::ToolResult {
                    tool_use_id: "t2".into(),
                    content: "boom".into(),
                    is_error: true,
                    images: Vec::new(),
                    diff: Vec::new(),
                    diff_stats: Some(crate::agent::types::DiffStats {
                        added: 3,
                        removed: 1,
                    }),
                },
            ],
        );
        let lines = transcript(&session);
        let round = lines.last().expect("assistant line");
        assert_eq!(round["type"], "assistant");
        assert_eq!(round["text"], "answer");
        assert_eq!(round["thinking"], "why");
        assert_eq!(round["thinkingSignature"], "sig");
        let tools = round["tools"].as_array().expect("tools");
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["name"], "Read");
        assert_eq!(tools[0]["output"], "file body");
        assert_eq!(tools[0]["ok"], true);
        assert_eq!(tools[1]["output"], "boom");
        assert_eq!(tools[1]["ok"], false, "an error result is marked not ok");
        assert_eq!(tools[1]["diffStats"], json!({"added": 3, "removed": 1}));
        assert!(tools[0].get("diffStats").is_none());
    }

    #[test]
    fn model_switch_and_reset_markers_land_in_the_record() {
        let dir = temp_dir("markers");
        let session = session("recorder-markers", &dir);
        session.take_remote_origin();
        record_model(&session);
        record_reset(&session, "cp-1");
        let lines = transcript(&session);
        assert_eq!(lines.last().expect("reset line")["checkpointId"], "cp-1");
        assert_eq!(lines.last().expect("reset line")["type"], "reset");
        let model = &lines[lines.len() - 2];
        assert_eq!(model["type"], "model");
        assert_eq!(model["model"]["model"], "test-model");
    }

    #[test]
    fn the_meta_title_is_the_trimmed_first_line_capped_at_sixty_chars() {
        let dir = temp_dir("title");
        let session = session("recorder-title", &dir);
        session.take_remote_origin();
        let long = format!("   {}\nrest of the message", "x".repeat(80));
        record_user(&session, &long);
        let lines = transcript(&session);
        let title = lines[0]["title"].as_str().expect("title");
        assert!(!title.contains('\n'), "only the first line is the title");
        assert_eq!(
            title.chars().count(),
            61,
            "sixty characters plus one ellipsis: {title}"
        );
        assert!(title.ends_with('…'), "{title}");
    }
}
