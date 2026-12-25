//! Agent configuration, catalog and instruction commands.

use super::*;

#[tauri::command]
pub async fn agent_get_config(_state: State<'_, AppState>) -> CmdResult<crate::agent::AgentConfig> {
    // Same reasoning as config.rs: a sync command runs on the main thread, so
    // every IO call goes to the worker pool.
    tauri::async_runtime::spawn_blocking(|| Ok(crate::agent::AgentConfig::load()))
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

#[tauri::command]
pub async fn agent_save_config(
    state: State<'_, AppState>,
    config: crate::agent::AgentConfig,
) -> CmdResult<()> {
    let log_requests = config.log_requests;
    let subagent_concurrency = config.subagent_concurrency;
    tauri::async_runtime::spawn_blocking(move || config.save())
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))??;
    // The request-record switch belongs to the conversation, not to the
    // settings file: a save pushes it into the sessions already open, so the
    // very next request is recorded (subagents created later inherit it).
    let sessions: Vec<Arc<crate::agent::session::Session>> = state
        .sessions
        .lock()
        .map(|registry| registry.values().cloned().collect())
        .unwrap_or_default();
    for session in sessions {
        session.set_log_requests(log_requests);
        // Same for the subagent ceiling: the gate reads the limit on every
        // acquire, so a save applies to the next dispatch without a restart.
        session.agent_gate.set_limit(subagent_concurrency);
    }
    Ok(())
}

/// Remaining quota of one configured provider, for the composer footnote.
/// Reads the provider's key from the current catalog and asks its gateway
/// (LiteLLM `/v1/key/quota` or MiniMax coding-plan remains).
#[tauri::command]
pub async fn agent_provider_quota(
    provider_id: String,
) -> CmdResult<crate::agent::quota::ProviderQuota> {
    let cfg = tauri::async_runtime::spawn_blocking(crate::agent::AgentConfig::load)
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?;
    let provider = cfg
        .providers
        .iter()
        .find(|p| p.id == provider_id)
        .ok_or_else(|| format!("PROVIDER_NOT_FOUND: 未知的供应商 {provider_id}"))?;
    crate::agent::quota::fetch(provider).await
}

/// Remembers the active model selection of one agent mode (the ⌘M provider
/// switch). Only that mode's new sessions follow it; other modes keep their
/// own selection and open sessions keep the one they started with.
#[tauri::command]
pub async fn agent_set_mode_selection(
    mode: String,
    selection: crate::agent::models::ModelSelection,
) -> CmdResult<crate::agent::models::ModelSelection> {
    let agent_mode = crate::agent::home::AgentMode::parse(&mode)
        .ok_or_else(|| format!("INVALID_MODE: 未知的会话模式 {mode:?}"))?;
    tauri::async_runtime::spawn_blocking(
        move || -> Result<crate::agent::models::ModelSelection, String> {
            let mut cfg = crate::agent::AgentConfig::load();
            let resolved = cfg.resolve(Some(&selection))?;
            if resolved.api_key.is_empty() {
                return Err(format!(
                    "NO_API_KEY: 供应商 {} 没有填写 API Key",
                    resolved.provider_name
                ));
            }
            let normalized = resolved.selection();
            cfg.mode_selections
                .insert(agent_mode.id().to_string(), normalized.clone());
            cfg.save()?;
            Ok(normalized)
        },
    )
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// The subagent definitions the settings page configures a model for (CC's
/// `--agents` list: id, display name, description).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInfo {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[tauri::command]
pub fn agent_list_subagents() -> CmdResult<Vec<SubagentInfo>> {
    let names: std::collections::BTreeMap<String, String> = defs::registry()
        .into_iter()
        .map(|d| {
            let name = d.display_name().to_string();
            (d.id, name)
        })
        .collect();
    Ok(defs::subagent_listing()
        .into_iter()
        .map(|(id, description)| SubagentInfo {
            name: names.get(&id).cloned().unwrap_or_else(|| id.clone()),
            id,
            description,
        })
        .collect())
}

/// The thinking levels a new model of this protocol/gateway starts with (the
/// settings page fills the editor with them before the first save).
#[tauri::command]
pub fn agent_default_levels(
    protocol: String,
    model: String,
    base_url: String,
    max_tokens: u32,
) -> CmdResult<Vec<crate::agent::models::ThinkingLevel>> {
    Ok(crate::agent::models::default_levels(
        &protocol, &model, &base_url, max_tokens,
    ))
}

/// System prompt for titling: only the title itself, no restating the whole
/// sentence and no extra punctuation.
const TITLE_SYSTEM_PROMPT: &str = "You are titling a conversation. From the user's first message, produce a short title that captures its topic: at most 14 Chinese characters (at most 8 words in English); no quotes, no book-title marks, no trailing punctuation, no prefix such as \"Title:\"; output only the title itself.";

/// Titles a session from **its own** first message by asking the model for a
/// short title.
///
/// Shares the model configuration with the conversation (a restored session
/// passes its own selection / snapshot); sends one short request only,
/// registers no session and enters no session history. On failure the caller
/// keeps its locally truncated title.
///
/// `session_id` is the conversation the title belongs to: when recording is on,
/// this request lands in that conversation's record file too (the record is
/// what shows whether the prompt the title saw matches the session).
#[tauri::command]
pub async fn agent_generate_title(
    state: State<'_, AppState>,
    text: String,
    model: Option<crate::agent::models::SessionModelConfig>,
    selection: Option<crate::agent::models::ModelSelection>,
    session_id: Option<String>,
) -> CmdResult<String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("BAD_ARGS: text".into());
    }
    let cfg = crate::agent::AgentConfig::load();
    let resolved = cfg.resolve_session(selection.as_ref(), model.as_ref())?;
    if resolved.api_key.is_empty() {
        return Err("NO_API_KEY: 在设置的 Agent 部分填写 API Key".into());
    }
    // The session may already be gone (a restored conversation whose panel was
    // closed): then the request simply has no record to join.
    let session = session_id.as_deref().and_then(|id| {
        state
            .sessions
            .lock()
            .ok()
            .and_then(|registry| registry.get(id).cloned())
    });
    let log = session.as_ref().and_then(|session| session.request_log());
    let opts = crate::agent::provider::TurnOptions {
        max_tokens: None,
        abort: crate::agent::cancel::Abort::new(),
        thinking: false,
        log,
        session: session_id.unwrap_or_default(),
        purpose: "title",
        cache_write: true,
    };
    let provider = Provider::from_resolved(&resolved);
    let items = vec![crate::agent::types::ChatItem::user_text(&text)];
    let collected = Mutex::new(String::new());
    provider
        .stream_turn_with(
            TITLE_SYSTEM_PROMPT,
            &items,
            &[],
            &|event| {
                if let crate::agent::types::AgentEvent::TextDelta { text } = event {
                    if let Ok(mut buf) = collected.lock() {
                        buf.push_str(&text);
                    }
                }
            },
            &opts,
        )
        .await?;
    collected.into_inner().map_err(|e| e.to_string())
}

/// Skill inventory for the settings page and the input box's `/` completion
/// (discovered on every call, so it reflects what is actually on disk). The
/// mode decides the roots; `workdir` adds the code project's `.agents/skills`
/// for coding sessions.
#[tauri::command]
pub async fn agent_list_skills(
    mode: Option<String>,
    workdir: Option<String>,
) -> CmdResult<Vec<crate::agent::skills::SkillInfo>> {
    let agent_mode = crate::agent::home::AgentMode::parse(mode.as_deref().unwrap_or("study"))
        .ok_or_else(|| "INVALID_MODE".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::agent::home::mode_root(agent_mode);
        let project = workdir.map(PathBuf::from).filter(|path| path.is_dir());
        let settings_project = if agent_mode.reads_project() {
            project.as_deref()
        } else {
            None
        };
        let settings = crate::agent::settings::load(agent_mode, &root, settings_project).settings;
        Ok(SkillRegistry::discover(
            agent_mode,
            &root,
            project.as_deref(),
            &settings.skill_dirs,
            &settings.disabled_skills,
        )
        .skills)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// The settings page's MCP list: every configured server of the current mode,
/// with the scope that defines it (the vault's user file, the code project's
/// checked-in file, its local override) and the result of a live check.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatusReport {
    pub mode: String,
    pub project: Option<String>,
    /// Whether the mode's tool set registers `mcp` at all. A mode without it
    /// (invest) can hold a server list but never connects one.
    pub mcp_enabled: bool,
    pub servers: Vec<crate::agent::mcp::McpServerStatus>,
}

/// Checks MCP connectivity for the settings page. The check really connects
/// (and lists tools), because a configured server that cannot start is the
/// case the page exists to show; connections are dropped when the check ends.
#[tauri::command]
pub async fn agent_mcp_status(mode: String, workdir: Option<String>) -> CmdResult<McpStatusReport> {
    let agent_mode = crate::agent::home::AgentMode::parse(&mode)
        .ok_or_else(|| format!("INVALID_MODE: {mode}"))?;
    let project = workdir
        .map(PathBuf::from)
        .filter(|path| path.is_dir() && agent_mode.reads_project());
    let (loaded, trust) = {
        let settings_project = project.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let root = crate::agent::home::mode_root(agent_mode);
            let loaded =
                crate::agent::settings::load(agent_mode, &root, settings_project.as_deref());
            // The approvals are a small file; loading them next to the settings
            // keeps the whole read on one worker, not on the command thread.
            let trust = crate::agent::trust::TrustStore::load(settings_project.as_deref());
            (loaded, trust)
        })
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
    };
    let mcp_enabled = defs::definition(agent_mode.id())
        .map(|def| def.mcp_enabled())
        .unwrap_or(false);
    let servers = crate::agent::mcp::probe_all(
        &loaded.settings.mcp_servers,
        &loaded.settings.disabled_mcp_servers,
        &loaded.mcp_sources,
        &trust,
        mcp_enabled,
    )
    .await;
    Ok(McpStatusReport {
        mode: agent_mode.id().to_string(),
        project: project.map(|path| path.to_string_lossy().to_string()),
        mcp_enabled,
        servers,
    })
}

/// Approves one project-scope MCP server: records the digest of its current
/// definition in the vault (`trusted-mcp.json`), which is what lets a session
/// start it and the status check spawn it. The definition is read again here
/// rather than taken from the UI, so a stale page cannot approve something
/// else.
#[tauri::command]
pub async fn agent_trust_mcp_server(mode: String, workdir: String, name: String) -> CmdResult<()> {
    let agent_mode = crate::agent::home::AgentMode::parse(&mode)
        .ok_or_else(|| format!("INVALID_MODE: {mode}"))?;
    let project = PathBuf::from(&workdir);
    if !agent_mode.reads_project() || !project.is_dir() {
        return Err(format!("INVALID_WORKDIR: {} 不是代码项目", workdir));
    }
    let loaded_project = project.clone();
    let loaded = tauri::async_runtime::spawn_blocking(move || {
        let root = crate::agent::home::mode_root(agent_mode);
        crate::agent::settings::load(agent_mode, &root, Some(&loaded_project))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?;
    let cfg = loaded
        .settings
        .mcp_servers
        .get(&name)
        .cloned()
        .ok_or_else(|| format!("UNKNOWN_SERVER: {name} 不在当前配置里"))?;
    let scope = loaded
        .mcp_sources
        .get(&name)
        .map(|source| source.scope)
        .unwrap_or(crate::agent::settings::McpScope::User);
    if scope == crate::agent::settings::McpScope::User {
        return Err(format!("ALREADY_TRUSTED: {name} 来自用户级配置"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::agent::trust::TrustStore::load(Some(&project)).approve(&name, &cfg)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// The code project's index for the composer's `@` completion (CC's
/// `git ls-files` snapshot plus its directory names): relative paths,
/// `.gitignore` respected, sorted, capped. Hidden entries are kept — the
/// project's `.agents/skills` lives under a dot directory — while the
/// dependency and build directories are pruned by name.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectIndex {
    /// Files the model can read.
    pub files: Vec<String>,
    /// Directories the user can reference as a whole (`@dir/`): the mention
    /// attaches a one-level listing, so a folder with no files still makes
    /// sense (an empty source tree, a docs folder added before its notes).
    pub dirs: Vec<String>,
}

#[tauri::command]
pub async fn agent_list_project_entries(
    _state: State<'_, AppState>,
    workdir: String,
) -> CmdResult<ProjectIndex> {
    let root = PathBuf::from(&workdir);
    if !root.is_dir() {
        return Ok(ProjectIndex {
            files: Vec::new(),
            dirs: Vec::new(),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Both halves come from the same walk, so a directory that the agent
        // can see is exactly one it can be pointed at. The two caps keep a
        // huge tree from turning the completion list into a dump.
        const MAX_FILES: usize = 2000;
        const MAX_DIRS: usize = 1000;
        let mut files: Vec<String> = Vec::new();
        let mut dirs: Vec<String> = Vec::new();
        for entry in crate::code::project::walk_mentions(root.clone()) {
            let Ok(path) = entry else { continue };
            let Ok(rel) = path.strip_prefix(&root) else {
                continue;
            };
            let rel = rel.to_string_lossy().to_string();
            // The walk yields the project root itself (depth 0); it is the
            // `@` list's context, not a candidate.
            if rel.is_empty() {
                continue;
            }
            if path.is_dir() {
                if dirs.len() < MAX_DIRS {
                    dirs.push(rel);
                }
            } else if path.is_file() && files.len() < MAX_FILES {
                files.push(rel);
            }
            if files.len() >= MAX_FILES && dirs.len() >= MAX_DIRS {
                break;
            }
        }
        files.sort();
        dirs.sort();
        Ok(ProjectIndex { files, dirs })
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// The body of one skill, rendered exactly as the `Skill` tool would: the
/// base directory its relative paths resolve against, its body with `args`
/// substituted, and its sibling files. The client expands `/name` with it
/// before sending (CC's `processPromptSlashCommand`); the model calls the
/// `Skill` tool only for a skill it picks itself.
#[tauri::command]
pub async fn agent_read_skill(
    mode: Option<String>,
    workdir: Option<String>,
    name: String,
    args: Option<String>,
) -> CmdResult<String> {
    let agent_mode = crate::agent::home::AgentMode::parse(mode.as_deref().unwrap_or("study"))
        .ok_or_else(|| "INVALID_MODE".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::agent::home::mode_root(agent_mode);
        let project = workdir.map(PathBuf::from).filter(|path| path.is_dir());
        let settings_project = if agent_mode.reads_project() {
            project.as_deref()
        } else {
            None
        };
        let settings = crate::agent::settings::load(agent_mode, &root, settings_project).settings;
        let registry = SkillRegistry::discover(
            agent_mode,
            &root,
            project.as_deref(),
            &settings.skill_dirs,
            &settings.disabled_skills,
        );
        registry
            .load(&name, args.as_deref().unwrap_or(""))
            .ok_or_else(|| format!("SKILL_NOT_FOUND: {}", name))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}
