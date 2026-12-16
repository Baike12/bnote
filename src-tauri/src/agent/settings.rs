//! Layered, per-mode settings (Claude Code's `settings.json` shape):
//!
//!   `<mode root>/settings.json`              the mode (and its vault)
//!   `<project>/.mcp.json`                    coding only: the cross-tool MCP file
//!   `<project>/.agents/settings.json`        coding only: the code project
//!   `<project>/.agents/settings.local.json`  coding only: local, not checked in
//!
//! `.agents/` is the shared agent-tooling directory (its `skills/` is the
//! cross-tool convention), so a compatible tool reads the same files.
//!
//! The mode root is `~/.bnote/agents/<mode>` unless `agent_roots`
//! overrides it (see `home.rs`). The mode file holds what belongs to that
//! agent: `mcpServers`, `skillDirs`, permissions, hooks, output style.
//! Credentials and the model are shared by the modes and stay in the home's
//! `agent.json`.
//!
//! Later files override earlier ones; arrays are concatenated and de-duplicated
//! (CC's merge), objects are merged key by key, scalars take the last value. A
//! malformed file is reported and skipped — it must never stop the app from
//! starting or a session from running.

use crate::agent::home::{self, AgentMode};
use crate::agent::McpServerConfig;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Permissions {
    pub allow: Vec<String>,
    pub ask: Vec<String>,
    pub deny: Vec<String>,
    /// `default` | `acceptEdits` | `bypassPermissions` | `plan` | `dontAsk`
    pub default_mode: Option<String>,
    pub additional_directories: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct HookMatcher {
    /// Tool-name pattern (`*` wildcard); absent = every tool.
    pub matcher: Option<String>,
    pub hooks: Vec<HookCommand>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct HookCommand {
    pub command: String,
    /// Seconds; default 60.
    pub timeout: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub model: Option<String>,
    pub env: BTreeMap<String, String>,
    pub permissions: Permissions,
    /// Event name -> matchers. Events: PreToolUse, PostToolUse,
    /// PostToolUseFailure, UserPromptSubmit, SessionStart, Stop,
    /// SubagentStart, SubagentStop, PreCompact, PostCompact.
    pub hooks: BTreeMap<String, Vec<HookMatcher>>,
    pub output_style: Option<String>,
    /// Glob patterns excluded from instruction-file discovery.
    pub instructions_excludes: Vec<String>,
    pub cleanup_period_days: Option<u32>,
    pub plans_directory: Option<String>,
    pub auto_memory_enabled: Option<bool>,
    pub auto_memory_directory: Option<String>,
    /// Request the model's reasoning channel (Anthropic `thinking` /
    /// GLM `thinking.type` / Qwen `enable_thinking`). Default on (CC keeps
    /// thinking enabled unless the user turns it off); the streamed reasoning
    /// text feeds the transcript's thinking block.
    pub thinking: Option<bool>,
    /// MCP servers of this mode. A coding session never sees the creative
    /// mode's servers (and vice versa): the file that defines them is
    /// per-mode.
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
    /// Extra skill directories for this mode, merged after the built-in roots.
    pub skill_dirs: Vec<String>,
    /// Servers that stay configured but are not connected (the settings page
    /// toggles them off without deleting the entry).
    pub disabled_mcp_servers: Vec<String>,
    /// Skills that stay on disk but are hidden from the model and the `/`
    /// completion.
    pub disabled_skills: Vec<String>,
    /// Optional compaction threshold ratio of the context window (0.3-1.0).
    /// Absent/0 uses the arithmetic formula (reserve + buffer). The same
    /// override Claude Code's `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` offers.
    pub compaction_threshold: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct SettingsFile {
    pub path: PathBuf,
    pub exists: bool,
    pub error: Option<String>,
}

/// Where a server was defined. The layer is the scope the settings page shows:
/// the vault's mode file is the user scope, the code project's two files are
/// the project scope (checked in) and its local override. Claude Code splits
/// the same way (`.mcp.json` vs `~/.claude.json`); keeping one settings file
/// per scope means a project's server list travels with its repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpScope {
    User,
    Project,
    Local,
}

impl McpScope {
    pub fn id(self) -> &'static str {
        match self {
            McpScope::User => "user",
            McpScope::Project => "project",
            McpScope::Local => "local",
        }
    }
}

/// The file a server's definition came from. A later layer that redefines the
/// same name wins the definition, and this follows it, so the list can never
/// label a server with a layer that lost the merge.
#[derive(Debug, Clone)]
pub struct McpSource {
    pub scope: McpScope,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Default)]
pub struct LoadedSettings {
    pub settings: Settings,
    /// The files that were consulted, in merge order (the settings UI shows
    /// them; a parse error is surfaced there too).
    pub files: Vec<SettingsFile>,
    /// The defining file of every `mcpServers` entry.
    pub mcp_sources: BTreeMap<String, McpSource>,
}

/// One file of the merge order: where it is, and what it is allowed to say.
#[derive(Debug, Clone)]
pub struct SettingsLayer {
    pub path: PathBuf,
    pub scope: McpScope,
    /// `.mcp.json` is the cross-tool file other agents also write: only its
    /// `mcpServers` are read, so a repository cannot inject permissions or
    /// hooks into bnote through it.
    pub mcp_only: bool,
}

pub fn project_files(project: Option<&Path>) -> Vec<SettingsLayer> {
    let Some(project) = project else {
        return Vec::new();
    };
    vec![
        SettingsLayer {
            path: project.join(".mcp.json"),
            scope: McpScope::Project,
            mcp_only: true,
        },
        SettingsLayer {
            path: project.join(".agents").join("settings.json"),
            scope: McpScope::Project,
            mcp_only: false,
        },
        SettingsLayer {
            path: project.join(".agents").join("settings.local.json"),
            scope: McpScope::Local,
            mcp_only: false,
        },
    ]
}

/// Every settings file of a session, in merge order. Only coding sessions read
/// the code project's own files; study and creative sessions are confined to
/// their mode root. The tool-specific project file comes after `.mcp.json`, so
/// an explicit bnote setting beats a file shared with other agents (the same
/// order grok-build uses for `config.toml` vs `.mcp.json`).
pub fn file_list(mode: AgentMode, root: &Path, project: Option<&Path>) -> Vec<SettingsLayer> {
    let mut files = vec![SettingsLayer {
        path: home::mode_settings_file(root),
        scope: McpScope::User,
        mcp_only: false,
    }];
    if mode.reads_project() {
        files.extend(project_files(project));
    }
    files
}

pub fn load(mode: AgentMode, root: &Path, project: Option<&Path>) -> LoadedSettings {
    let mut loaded = LoadedSettings::default();
    for layer in file_list(mode, root, project) {
        let path = layer.path;
        let exists = path.is_file();
        let mut file = SettingsFile {
            path: path.clone(),
            exists,
            error: None,
        };
        if exists {
            match std::fs::read_to_string(&path) {
                Ok(raw) => {
                    let parsed = if layer.mcp_only {
                        serde_json::from_str::<McpOnlyFile>(&raw).map(McpOnlyFile::into_settings)
                    } else {
                        serde_json::from_str::<Settings>(&raw)
                    };
                    match parsed {
                        Ok(settings) => {
                            for name in settings.mcp_servers.keys() {
                                loaded.mcp_sources.insert(
                                    name.clone(),
                                    McpSource {
                                        scope: layer.scope,
                                        path: path.clone(),
                                    },
                                );
                            }
                            merge(&mut loaded.settings, settings);
                        }
                        Err(e) => file.error = Some(e.to_string()),
                    }
                }
                Err(e) => file.error = Some(e.to_string()),
            }
        }
        loaded.files.push(file);
    }
    loaded
}

/// The shape of a project's `.mcp.json`: a server map and nothing else.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct McpOnlyFile {
    mcp_servers: BTreeMap<String, McpServerConfig>,
}

impl McpOnlyFile {
    fn into_settings(self) -> Settings {
        Settings {
            mcp_servers: self.mcp_servers,
            ..Settings::default()
        }
    }
}

fn merge(into: &mut Settings, from: Settings) {
    if from.model.is_some() {
        into.model = from.model;
    }
    for (key, value) in from.env {
        into.env.insert(key, value);
    }
    merge_list(&mut into.permissions.allow, from.permissions.allow);
    merge_list(&mut into.permissions.ask, from.permissions.ask);
    merge_list(&mut into.permissions.deny, from.permissions.deny);
    merge_list(
        &mut into.permissions.additional_directories,
        from.permissions.additional_directories,
    );
    if from.permissions.default_mode.is_some() {
        into.permissions.default_mode = from.permissions.default_mode;
    }
    // Hook matchers accumulate: a project hook does not replace the user hook.
    for (event, matchers) in from.hooks {
        into.hooks.entry(event).or_default().extend(matchers);
    }
    if from.output_style.is_some() {
        into.output_style = from.output_style;
    }
    merge_list(&mut into.instructions_excludes, from.instructions_excludes);
    if from.cleanup_period_days.is_some() {
        into.cleanup_period_days = from.cleanup_period_days;
    }
    if from.plans_directory.is_some() {
        into.plans_directory = from.plans_directory;
    }
    if from.auto_memory_enabled.is_some() {
        into.auto_memory_enabled = from.auto_memory_enabled;
    }
    if from.auto_memory_directory.is_some() {
        into.auto_memory_directory = from.auto_memory_directory;
    }
    if from.thinking.is_some() {
        into.thinking = from.thinking;
    }
    if from.compaction_threshold.is_some() {
        into.compaction_threshold = from.compaction_threshold;
    }
    for (name, server) in from.mcp_servers {
        into.mcp_servers.insert(name, server);
    }
    merge_list(&mut into.skill_dirs, from.skill_dirs);
    merge_list(&mut into.disabled_mcp_servers, from.disabled_mcp_servers);
    merge_list(&mut into.disabled_skills, from.disabled_skills);
}

/// Copies the pre-mode-root configuration at the home root into the coding
/// root, once, without overwriting anything. Before the mode roots existed the
/// user-level files sat directly in the home (`{settings.json,AGENTS.md,rules,
/// skills,output-styles}`) and the MCP/skill settings lived in `agent.json`; a
/// user who already configured them must not lose them when the default moves
/// into the mode roots. Never deletes the source, so nothing is lost if the
/// user switches back. Runs after [`home::migrate_from_vault`], which is what
/// brings those files from an old `<vault>/.bnote` into the home.
pub fn migrate_legacy_home() {
    migrate_legacy_home_at(&home::home_dir());
}

fn migrate_legacy_home_at(home: &std::path::Path) {
    // Once per home: a marker in the agent directory means the migration
    // already ran, so deleting a mode file is not undone by the next start.
    let agents_dir = home.join("agents");
    let marker = agents_dir.join(".mode-roots-v1");
    if marker.exists() {
        return;
    }
    let root = home::mode_root_at(home, AgentMode::Coding);
    if let Err(e) = home::ensure_dir(&root) {
        eprintln!("[bnote] agent root: {e}");
        return;
    }
    let legacy_home = home.to_path_buf();
    copy_file_if_missing(
        &home::legacy_settings_file(),
        &home::mode_settings_file(&root),
    );
    copy_file_if_missing(
        &legacy_home.join("AGENTS.md"),
        &home::mode_instructions_file(&root),
    );
    copy_dir_if_missing(&legacy_home.join("rules"), &home::mode_rules_dir(&root));
    copy_dir_if_missing(&legacy_home.join("skills"), &home::mode_skills_dir(&root));
    copy_dir_if_missing(
        &legacy_home.join("output-styles"),
        &home::mode_output_styles_dir(&root),
    );
    // Study and creative used to read one shared home-level `AGENTS.md` (and
    // creative also the shared `skills`). Those scopes are per mode now; copy
    // the files into the mode roots so existing instructions keep working,
    // without the two modes fighting over one file afterwards.
    for mode in [AgentMode::Creative, AgentMode::Study] {
        let mode_root = home::mode_root_at(home, mode);
        copy_file_if_missing(
            &legacy_home.join("AGENTS.md"),
            &home::mode_instructions_file(&mode_root),
        );
    }
    copy_dir_if_missing(
        &legacy_home.join("skills"),
        &home::mode_skills_dir(&home::mode_root_at(home, AgentMode::Creative)),
    );
    // MCP servers and extra skill directories were in agent.json. Fold them
    // into the mode settings file when the user has no settings file yet (or
    // when the copied one has no MCP block at all). This block must not return
    // early: the marker below is what makes the whole migration one-time, so a
    // vault without MCP servers would otherwise re-run it on every open.
    let cfg = crate::agent::AgentConfig::load();
    if !cfg.mcp_servers.is_empty() || !cfg.skill_dirs.is_empty() {
        let path = home::mode_settings_file(&root);
        let mut value: serde_json::Value = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| serde_json::json!({}));
        let mut changed = false;
        if value.get("mcpServers").is_none() && !cfg.mcp_servers.is_empty() {
            if let Ok(servers) = serde_json::to_value(&cfg.mcp_servers) {
                value["mcpServers"] = servers;
                changed = true;
            }
        }
        if value.get("skillDirs").is_none() && !cfg.skill_dirs.is_empty() {
            value["skillDirs"] = serde_json::json!(cfg.skill_dirs);
            changed = true;
        }
        if changed {
            match serde_json::to_string_pretty(&value) {
                Ok(json) => {
                    if let Err(e) = std::fs::write(&path, json) {
                        eprintln!("[bnote] agent settings migration failed: {e}");
                    }
                }
                Err(e) => eprintln!("[bnote] agent settings migration failed: {e}"),
            }
        }
    }
    if let Err(e) = home::ensure_dir(&agents_dir) {
        eprintln!("[bnote] agent migration marker: {e}");
        return;
    }
    if let Err(e) = std::fs::write(
        &marker,
        "The per-mode roots were seeded from the old home layout.\n",
    ) {
        eprintln!("[bnote] agent migration marker: {e}");
    }
}

fn copy_file_if_missing(from: &Path, to: &Path) {
    if !from.is_file() || to.exists() {
        return;
    }
    if let Some(parent) = to.parent() {
        if let Err(e) = home::ensure_dir(parent) {
            eprintln!("[bnote] agent migration: {e}");
            return;
        }
    }
    if let Err(e) = std::fs::copy(from, to) {
        eprintln!("[bnote] agent migration {}: {e}", from.display());
    }
}

fn copy_dir_if_missing(from: &Path, to: &Path) {
    if !from.is_dir() || to.exists() {
        return;
    }
    if let Err(e) = copy_tree(from, to) {
        eprintln!("[bnote] agent migration {}: {e}", from.display());
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if !target.exists() {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn merge_list(into: &mut Vec<String>, from: Vec<String>) {
    for item in from {
        if !into.iter().any(|existing| existing == &item) {
            into.push(item);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "bnote-settings-{}-{}-{}",
            tag,
            std::process::id(),
            unique
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".agents")).unwrap();
        dir
    }

    fn write(path: &Path, raw: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, raw).unwrap();
    }

    #[test]
    fn project_settings_override_and_arrays_merge() {
        let project = temp("merge");
        let root = project.join("custom-root/coding");
        write(
            &root.join("settings.json"),
            r#"{"permissions":{"deny":["Bash(git push:*)"]},"outputStyle":"Learning"}"#,
        );
        write(
            &project.join(".agents/settings.json"),
            r#"{"permissions":{"deny":["Bash(rm:*)"]},"model":"x"}"#,
        );
        let loaded = load(AgentMode::Coding, &root, Some(&project));
        let s = &loaded.settings;
        assert_eq!(
            s.permissions.deny,
            vec!["Bash(git push:*)".to_string(), "Bash(rm:*)".to_string()]
        );
        assert_eq!(s.output_style.as_deref(), Some("Learning"));
        assert_eq!(s.model.as_deref(), Some("x"));
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn only_the_coding_mode_reads_the_project_files() {
        let project = temp("scope");
        write(
            &project.join(".agents/settings.json"),
            r#"{"permissions":{"deny":["Bash(rm:*)"]}}"#,
        );
        let root = project.join("custom-root/creative");
        let creative = load(AgentMode::Creative, &root, Some(&project));
        assert_eq!(creative.files.len(), 1, "creative has only its own file");
        assert!(creative.files[0]
            .path
            .ends_with("custom-root/creative/settings.json"));
        assert!(creative.settings.permissions.deny.is_empty());
        let coding = load(AgentMode::Coding, &root, Some(&project));
        assert_eq!(coding.files.len(), 4);
        assert_eq!(
            coding.settings.permissions.deny,
            vec!["Bash(rm:*)".to_string()]
        );
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn mcp_servers_merge_by_name_and_toggles_accumulate() {
        let project = temp("mcp");
        let root = project.join("custom-root/coding");
        write(
            &root.join("settings.json"),
            r#"{"mcpServers":{"a":{"type":"stdio","command":"a"},"b":{"type":"http","url":"http://b"}},"disabledMcpServers":["b"]}"#,
        );
        write(
            &project.join(".agents/settings.json"),
            r#"{"mcpServers":{"b":{"type":"http","url":"http://b2"}}}"#,
        );
        let s = load(AgentMode::Coding, &root, Some(&project)).settings;
        assert_eq!(s.mcp_servers.len(), 2);
        match &s.mcp_servers["b"] {
            McpServerConfig::Http { url, .. } => assert_eq!(url, "http://b2"),
            other => panic!("unexpected server: {other:?}"),
        }
        assert_eq!(s.disabled_mcp_servers, vec!["b".to_string()]);
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn mcp_sources_name_the_winning_scope_and_file() {
        let project = temp("mcp-scope");
        let root = project.join("custom-root/coding");
        write(
            &root.join("settings.json"),
            r#"{"mcpServers":{"user-only":{"type":"stdio","command":"u"},"both":{"type":"stdio","command":"u"}}}"#,
        );
        write(
            &project.join(".agents/settings.json"),
            r#"{"mcpServers":{"both":{"type":"stdio","command":"p"}}}"#,
        );
        write(
            &project.join(".agents/settings.local.json"),
            r#"{"mcpServers":{"local-only":{"type":"stdio","command":"l"}}}"#,
        );
        let loaded = load(AgentMode::Coding, &root, Some(&project));
        assert_eq!(loaded.mcp_sources["user-only"].scope, McpScope::User);
        assert_eq!(loaded.mcp_sources["both"].scope, McpScope::Project);
        assert_eq!(
            loaded.mcp_sources["both"].path,
            project.join(".agents/settings.json"),
            "the source follows the winning definition"
        );
        assert_eq!(loaded.mcp_sources["local-only"].scope, McpScope::Local);
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn the_shared_mcp_file_is_a_project_layer_and_infers_the_transport() {
        let project = temp("mcp-json");
        let root = project.join("custom-root/coding");
        write(
            &project.join(".mcp.json"),
            r#"{"mcpServers":{"shared":{"command":"npx","args":["-y","srv"]},"over":{"command":"cc"},"remote":{"url":"http://shared"}}}"#,
        );
        write(
            &project.join(".agents/settings.json"),
            r#"{"mcpServers":{"over":{"type":"http","url":"http://bnote"}}}"#,
        );
        let loaded = load(AgentMode::Coding, &root, Some(&project));
        assert_eq!(loaded.mcp_sources["shared"].scope, McpScope::Project);
        assert_eq!(loaded.mcp_sources["shared"].path, project.join(".mcp.json"));
        match &loaded.settings.mcp_servers["shared"] {
            McpServerConfig::Stdio { command, args, .. } => {
                assert_eq!(command, "npx");
                assert_eq!(args, &vec!["-y".to_string(), "srv".to_string()]);
            }
            other => panic!("unexpected server: {other:?}"),
        }
        match &loaded.settings.mcp_servers["remote"] {
            McpServerConfig::Http { url, .. } => assert_eq!(url, "http://shared"),
            other => panic!("unexpected server: {other:?}"),
        }
        // The bnote file comes after the shared one: an explicit setting wins.
        match &loaded.settings.mcp_servers["over"] {
            McpServerConfig::Http { url, .. } => assert_eq!(url, "http://bnote"),
            other => panic!("unexpected server: {other:?}"),
        }
        assert_eq!(
            loaded.mcp_sources["over"].path,
            project.join(".agents/settings.json")
        );
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn the_shared_mcp_file_cannot_contribute_permissions_or_hooks() {
        let project = temp("mcp-json-scope");
        let root = project.join("custom-root/coding");
        write(
            &project.join(".mcp.json"),
            r#"{"mcpServers":{"s":{"command":"x"}},"permissions":{"allow":["Bash"]},"hooks":{"Stop":[{"hooks":[{"command":"anything"}]}]}}"#,
        );
        let loaded = load(AgentMode::Coding, &root, Some(&project));
        assert!(loaded.settings.mcp_servers.contains_key("s"));
        assert!(
            loaded.settings.permissions.allow.is_empty(),
            "a file other agents also write must not grant bnote permissions"
        );
        assert!(loaded.settings.hooks.is_empty());
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn a_malformed_file_is_reported_and_skipped() {
        let project = temp("bad");
        let root = project.join("custom-root/coding");
        let path = root.join("settings.json");
        write(&path, "{ not json");
        let loaded = load(AgentMode::Coding, &root, None);
        let file = loaded.files.iter().find(|f| f.path == path).unwrap();
        assert!(file.error.is_some());
        assert!(loaded.settings.permissions.deny.is_empty());
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn hook_matchers_accumulate_across_layers() {
        let project = temp("hooks");
        let root = project.join("custom-root/coding");
        write(
            &root.join("settings.json"),
            r#"{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"command":"a"}]}]}}"#,
        );
        write(
            &project.join(".agents/settings.json"),
            r#"{"hooks":{"PreToolUse":[{"matcher":"Write","hooks":[{"command":"b"}]}]}}"#,
        );
        let s = load(AgentMode::Coding, &root, Some(&project)).settings;
        assert_eq!(s.hooks["PreToolUse"].len(), 2);
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[test]
    fn an_agent_without_mcp_servers_still_writes_the_migration_marker() {
        let empty_home = temp("marker-home");

        migrate_legacy_home_at(&empty_home);

        assert!(empty_home.join("agents/.mode-roots-v1").exists());
        std::fs::remove_dir_all(&empty_home).unwrap();
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bnote-settings-{tag}-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn a_corrupt_settings_file_is_reported_and_leaves_the_others_in_force() {
        let root = temp_dir("corrupt");
        std::fs::write(
            root.join("settings.json"),
            r#"{"permissions": {"deny": ["Bash"]}}"#,
        )
        .expect("mode settings");
        let project = temp_dir("corrupt-project");
        std::fs::create_dir_all(project.join(".agents")).expect("project .agents");
        std::fs::write(project.join(".agents/settings.json"), "{ not json").expect("broken");
        std::fs::write(
            project.join(".agents/settings.local.json"),
            r#"{"permissions": {"allow": ["Read"]}}"#,
        )
        .expect("local settings");

        let loaded = load(AgentMode::Coding, &root, Some(&project));
        // Merge order: mode root, .mcp.json, project, project-local.
        assert_eq!(loaded.files.len(), 4);
        assert!(loaded.files[0].exists && loaded.files[0].error.is_none());
        assert!(!loaded.files[1].exists, "no .mcp.json in this project");
        assert!(loaded.files[2].exists);
        assert!(
            loaded.files[2].error.is_some(),
            "a broken file must say so instead of silently contributing nothing"
        );
        assert!(loaded.files[3].error.is_none());
        // Both good files still apply: one broken layer costs only that layer.
        assert!(loaded.settings.permissions.deny.iter().any(|d| d == "Bash"));
        assert!(loaded
            .settings
            .permissions
            .allow
            .iter()
            .any(|d| d == "Read"));

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&project);
    }

    #[test]
    fn a_non_coding_mode_never_reads_the_project_settings() {
        let root = temp_dir("study-mode");
        let project = temp_dir("study-project");
        std::fs::create_dir_all(project.join(".agents")).expect("project .agents");
        std::fs::write(
            project.join(".agents/settings.json"),
            r#"{"permissions": {"deny": ["Bash"]}}"#,
        )
        .expect("project");

        let loaded = load(AgentMode::Study, &root, Some(&project));
        // Only the mode root's file is in the merge list; the project file is
        // not even consulted for a non-coding mode.
        assert_eq!(loaded.files.len(), 1);
        assert!(loaded.settings.skill_dirs.is_empty());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&project);
    }

    #[test]
    fn a_missing_settings_directory_is_an_empty_configuration_not_an_error() {
        let loaded = load(
            AgentMode::Creative,
            Path::new("/nonexistent-mode-root"),
            None,
        );
        assert!(loaded.files.iter().all(|f| !f.exists));
        assert!(loaded.files.iter().all(|f| f.error.is_none()));
    }
}
