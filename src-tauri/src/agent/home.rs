//! The agent's home and the per-mode configuration roots.
//!
//! **The home is `$HOME/.bnote`**, independent of the open vault — like
//! Claude Code's `~/.claude`. Everything the agent keeps — session records,
//! task lists, plans, memory, prompt history, its own config (`agent.json`,
//! the API key) — lives there, so a notebook stays a pure note directory.
//!
//! Two kinds of files under the home:
//!
//! - **Runtime and configuration state**: `projects/<sanitized project>/`,
//!   `tasks/`, `plans/`, `history.jsonl`, `agent.json`, `keybindings.json`,
//!   and the per-mode roots `<home>/agents/<mode>/` (`settings.json`,
//!   `AGENTS.md`, `skills/`, `rules/`, `output-styles/`). `agent.json` may
//!   override a mode root (`agent_roots`).
//! - **Per-vault content state** under `<home>/vaults/<sanitized vault>/`:
//!   study materials, project boards, daily links/footprints and reading
//!   positions. The vault key keeps two notebooks from sharing the same
//!   `pdfs/x.pdf` material identity or the same board name.
//!
//! A vault that still has the old `<vault>/.bnote` is migrated into that
//! layout once when it opens ([`migrate_from_vault`]); the source directory is
//! removed afterwards.
//!
//! `BNOTE_HOME` overrides the home directory (tests and the browser harness
//! use it); an E2E build can also pass `--bnote-home=<path>`. Every path
//! helper creates nothing; callers call [`ensure_dir`] where a directory must
//! exist.

use std::path::{Path, PathBuf};

mod migration;
pub use migration::migrate_from_vault;

/// The three agent shapes. The id is also the definition id in
/// `defs::registry()` and the folder name under `~/.bnote/agents`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentMode {
    Coding,
    Creative,
    Study,
    Invest,
}

impl AgentMode {
    pub fn id(self) -> &'static str {
        match self {
            AgentMode::Coding => "coding",
            AgentMode::Creative => "creative",
            AgentMode::Study => "study",
            AgentMode::Invest => "invest",
        }
    }

    pub fn parse(value: &str) -> Option<AgentMode> {
        match value.trim() {
            "coding" => Some(AgentMode::Coding),
            "creative" => Some(AgentMode::Creative),
            "study" => Some(AgentMode::Study),
            "invest" => Some(AgentMode::Invest),
            _ => None,
        }
    }

    /// Whether the mode reads the code project's own configuration on top of
    /// its root (only the coding agent is projected onto a repository).
    pub fn reads_project(self) -> bool {
        self == AgentMode::Coding
    }
}

/// Environment override for the home directory.
pub const HOME_ENV: &str = "BNOTE_HOME";

/// The E2E build's `--bnote-home=<path>` override.
///
/// An E2E run must never touch the real `~/.bnote`; the data-dir flag alone
/// only isolates `config.json` and friends.
static HOME_OVERRIDE: std::sync::RwLock<Option<PathBuf>> = std::sync::RwLock::new(None);

/// Sets the process-wide home override (`--bnote-home`). Called once from the
/// E2E startup path before anything reads the home.
pub fn set_home_override(path: Option<&Path>) {
    if let Ok(mut slot) = HOME_OVERRIDE.write() {
        *slot = path.map(Path::to_path_buf);
    }
}

/// `$HOME`: the user's home directory (the instruction walk stops here).
pub fn user_home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".to_string()))
}

/// `$HOME/.bnote`: the machine-level home. The agent home is always this
/// directory, with per-vault content state nested below it.
pub fn machine_home() -> PathBuf {
    user_home().join(".bnote")
}

/// The agent home: `--bnote-home`, else `BNOTE_HOME`, else `$HOME/.bnote`.
pub fn home_dir() -> PathBuf {
    if let Ok(slot) = HOME_OVERRIDE.read() {
        if let Some(path) = slot.clone() {
            return path;
        }
    }
    resolve_home(std::env::var(HOME_ENV).ok().as_deref(), machine_home())
}

/// The resolution itself, pure so it is testable without process-wide state:
/// the env override wins over the machine home.
fn resolve_home(env: Option<&str>, machine: PathBuf) -> PathBuf {
    if let Some(value) = env.map(str::trim) {
        if !value.is_empty() {
            return PathBuf::from(value);
        }
    }
    machine
}

/// `<home>/vaults/<sanitized vault path>`: the per-vault content state.
pub fn vault_state_dir(vault: &Path) -> PathBuf {
    vault_state_dir_at(&home_dir(), vault)
}

fn vault_state_dir_at(home: &Path, vault: &Path) -> PathBuf {
    home.join("vaults")
        .join(sanitize_path(&vault.to_string_lossy()))
}

pub fn ensure_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| format!("WRITE_FAILED: {} ({})", path.display(), e))
}

/// `<home>/agents/<mode>`: the agent's own configuration root, shared by every
/// vault.
pub fn default_mode_root(mode: AgentMode) -> PathBuf {
    default_mode_root_at(&home_dir(), mode)
}

pub fn default_mode_root_at(home: &Path, mode: AgentMode) -> PathBuf {
    home.join("agents").join(mode.id())
}

/// The effective mode root: the `agent_roots` override of `<home>/agent.json`
/// when set, the home default otherwise.
pub fn mode_root(mode: AgentMode) -> PathBuf {
    mode_root_at(&home_dir(), mode)
}

/// The same resolution against an explicit home (the one-time migration and
/// its tests run against a directory the caller owns).
pub fn mode_root_at(home: &Path, mode: AgentMode) -> PathBuf {
    match crate::agent::AgentConfig::load().agent_root(mode) {
        Some(path) => path,
        None => default_mode_root_at(home, mode),
    }
}

pub fn mode_settings_file(root: &Path) -> PathBuf {
    root.join("settings.json")
}

pub fn mode_instructions_file(root: &Path) -> PathBuf {
    root.join("AGENTS.md")
}

pub fn mode_skills_dir(root: &Path) -> PathBuf {
    root.join("skills")
}

pub fn mode_rules_dir(root: &Path) -> PathBuf {
    root.join("rules")
}

pub fn mode_output_styles_dir(root: &Path) -> PathBuf {
    root.join("output-styles")
}

/// `~/.agents/skills`: the Agent Skills convention shared by other tools.
pub fn shared_agents_skills() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".agents")
        .join("skills")
}

/// Claude Code's `sanitizePath` (sessionStoragePortable.ts): every character
/// that is not an ASCII letter or digit becomes `-`. Paths longer than 200
/// characters are truncated and given a stable hash suffix so two long paths
/// with the same prefix cannot collide.
pub fn sanitize_path(path: &str) -> String {
    let mapped: String = path
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    if mapped.chars().count() <= 200 {
        return mapped;
    }
    let head: String = mapped.chars().take(200).collect();
    format!("{}-{:016x}", head, fnv1a(path.as_bytes()))
}

/// FNV-1a 64-bit: stable across runs and platforms (no dependency).
pub(crate) fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// `project` plus its ancestors up to and including the git root (or the
/// user's home directory / filesystem root when there is no repository),
/// nearest first. The instruction walk reverses it (root first, so the deepest
/// file reads last and wins); skill discovery keeps it (the nearest
/// `.agents/skills` has the highest precedence).
pub fn project_ancestors(project: &Path) -> Vec<PathBuf> {
    // `$HOME` itself, not the agent home: the walk stops at the user's home
    // directory regardless of where the vault (and its `.bnote`) lives.
    let home = Some(user_home());
    let mut dirs = Vec::new();
    let mut cur = Some(project.to_path_buf());
    while let Some(dir) = cur {
        dirs.push(dir.clone());
        if dir.join(".git").exists() {
            break;
        }
        if home.as_ref().is_some_and(|h| dir == *h) {
            break;
        }
        cur = dir.parent().map(|p| p.to_path_buf());
    }
    dirs
}

/// `<home>/projects/<sanitized project root>`.
pub fn project_dir(root: &Path) -> PathBuf {
    home_dir()
        .join("projects")
        .join(sanitize_path(&root.to_string_lossy()))
}

/// `.../projects/<key>/<session id>` — the per-session runtime directory.
pub fn session_dir(root: &Path, session_id: &str) -> PathBuf {
    project_dir(root).join(sanitize_path(session_id))
}

/// `.../projects/<key>/<session id>.jsonl` — the main transcript.
pub fn session_transcript(root: &Path, session_id: &str) -> PathBuf {
    project_dir(root).join(format!("{}.jsonl", sanitize_path(session_id)))
}

pub fn subagents_dir(root: &Path, session_id: &str) -> PathBuf {
    session_dir(root, session_id).join("subagents")
}

pub fn tool_results_dir(root: &Path, session_id: &str) -> PathBuf {
    session_dir(root, session_id).join("tool-results")
}

/// `<home>/tasks/<list id>` (Claude Code's `getTasksDir`).
pub fn tasks_dir(list_id: &str) -> PathBuf {
    home_dir().join("tasks").join(sanitize_path(list_id))
}

/// `<home>/jobs/<list id>` — background job records and their output logs.
/// Keyed like the task list, so a restored conversation can show the jobs it
/// started and the panel can read a log that outlived the 200 KB memory tail.
pub fn jobs_dir(list_id: &str) -> PathBuf {
    home_dir().join("jobs").join(sanitize_path(list_id))
}

/// One session's todo list: `<agent home>/todos/<session list id>.json`. Keyed
/// like the task list (the record id of the session), so a restore finds it.
pub fn todo_file(list_id: &str) -> PathBuf {
    home_dir()
        .join("todos")
        .join(format!("{}.json", sanitize_path(list_id)))
}

pub fn plans_dir() -> PathBuf {
    home_dir().join("plans")
}

/// One session's goal: `<agent home>/goals/<list id>.json`. Keyed like the todo
/// list (the record id of the session), so a restore finds the same objective.
pub fn goal_file(list_id: &str) -> PathBuf {
    home_dir()
        .join("goals")
        .join(format!("{}.json", sanitize_path(list_id)))
}

/// `<home>/projects/<key>/memory` — the project's long-term memory.
pub fn memory_dir(root: &Path) -> PathBuf {
    project_dir(root).join("memory")
}

/// The pre-mode-root settings file at the home root. Kept only as the one-time
/// migration source for the coding root; nothing reads it at runtime any more.
pub fn legacy_settings_file() -> PathBuf {
    home_dir().join("settings.json")
}

pub fn history_file() -> PathBuf {
    home_dir().join("history.jsonl")
}

/// `<home>/logs/requests` — the debug records of model requests (one file per
/// conversation, written only while the `logRequests` setting is on).
pub fn request_log_dir() -> PathBuf {
    home_dir().join("logs").join("requests")
}

/// `.../logs/requests/<key>.jsonl`. The key is the conversation's transcript
/// record id, so a restored conversation appends to the same file.
pub fn request_log_file(key: &str) -> PathBuf {
    request_log_dir().join(format!("{}.jsonl", sanitize_path(key)))
}

/// The agent configuration file (provider/model/api key/MCP).
pub fn config_file() -> PathBuf {
    home_dir().join("agent.json")
}

/// Confines a caller-supplied path to the home directory (the path may not
/// exist yet).
pub fn ensure_within_home(path: &Path) -> Result<(), String> {
    crate::paths::ensure_within(&home_dir(), path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_replaces_every_non_alphanumeric_character() {
        assert_eq!(
            sanitize_path("/Users/a/CodeRepo/bnote"),
            "-Users-a-CodeRepo-bnote"
        );
        assert_eq!(sanitize_path("a_b.c"), "a-b-c");
    }

    #[test]
    fn long_paths_are_truncated_with_a_stable_hash() {
        let long = "a".repeat(300);
        let first = sanitize_path(&long);
        let second = sanitize_path(&long);
        assert_eq!(first, second);
        assert_eq!(first.chars().count(), 200 + 1 + 16);
        let other = sanitize_path(&format!("{long}b"));
        assert_ne!(first, other, "the hash separates equal prefixes");
    }

    #[test]
    fn project_paths_live_under_projects() {
        let dir = project_dir(Path::new("/tmp/proj"));
        assert!(dir.ends_with("projects/-tmp-proj"));
        assert!(session_transcript(Path::new("/tmp/proj"), "s1")
            .ends_with("projects/-tmp-proj/s1.jsonl"));
        assert!(subagents_dir(Path::new("/tmp/proj"), "s1")
            .ends_with("projects/-tmp-proj/s1/subagents"));
    }

    #[test]
    fn the_mode_root_is_the_same_for_every_vault() {
        let home = Path::new("/tmp/home");
        let _ = home;
        for mode in [
            AgentMode::Coding,
            AgentMode::Creative,
            AgentMode::Study,
            AgentMode::Invest,
        ] {
            assert!(default_mode_root(mode).ends_with(format!("agents/{}", mode.id())));
        }
    }

    #[test]
    fn mode_files_hang_off_the_root() {
        let root = Path::new("/tmp/agents/coding");
        assert_eq!(mode_settings_file(root), root.join("settings.json"));
        assert_eq!(mode_instructions_file(root), root.join("AGENTS.md"));
        assert_eq!(mode_skills_dir(root), root.join("skills"));
        assert_eq!(mode_rules_dir(root), root.join("rules"));
        assert_eq!(mode_output_styles_dir(root), root.join("output-styles"));
    }

    #[test]
    fn the_environment_override_wins_over_the_machine_home() {
        let machine = PathBuf::from("/Users/u/.bnote");
        assert_eq!(
            resolve_home(Some("/tmp/override"), machine.clone()),
            PathBuf::from("/tmp/override")
        );
        assert_eq!(resolve_home(None, machine.clone()), machine);
        assert_eq!(resolve_home(Some("  "), machine.clone()), machine);
    }

    #[test]
    fn the_home_has_no_vault_component() {
        assert!(!machine_home().to_string_lossy().contains("vault"));
        assert!(machine_home().ends_with(".bnote"));
    }

    #[test]
    fn a_vault_state_directory_is_keyed_by_the_vault_path() {
        let home = Path::new("/home/u/.bnote");
        let vault = Path::new("/notes/a");
        assert_eq!(
            vault_state_dir_at(home, vault),
            PathBuf::from("/home/u/.bnote/vaults/-notes-a")
        );
        assert_ne!(
            vault_state_dir_at(home, vault),
            vault_state_dir_at(home, Path::new("/notes/b")),
            "two vaults never share a state directory"
        );
    }

    #[test]
    fn the_todo_file_of_one_session_is_keyed_by_its_list_id() {
        let path = todo_file("s1794549391820-1");
        assert!(
            path.ends_with("todos/s1794549391820-1.json"),
            "{}",
            path.display()
        );
        // The id reaches a file name: everything outside [A-Za-z0-9] is folded,
        // so a slash or a dot can never escape the directory.
        let unsafe_path = todo_file("../a/b:c");
        assert!(
            unsafe_path.ends_with("todos/---a-b-c.json"),
            "{}",
            unsafe_path.display()
        );
    }
}
