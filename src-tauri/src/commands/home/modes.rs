use super::*;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFileInfo {
    pub path: String,
    pub exists: bool,
    /// A parse error of that file (the UI surfaces it instead of pretending
    /// the file is fine).
    pub error: Option<String>,
    /// `mode` | `project` | `local` (merge order, first wins for display).
    pub kind: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRootInfo {
    pub path: String,
    pub source: String,
    pub exists: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModePaths {
    pub mode: String,
    /// The effective root the mode reads and writes.
    pub root: String,
    /// The vault default, so the UI can show what the override replaces.
    pub default_root: String,
    /// The `agent_roots` override; null = the vault default is in use.
    pub override_path: Option<String>,
    /// Settings files in merge order, with their parse state.
    pub files: Vec<SettingsFileInfo>,
    /// The `AGENTS.md` of the mode root.
    pub instructions: String,
    pub instructions_exists: bool,
    /// The mode's own skills directory.
    pub skills_dir: String,
    /// Every scanned skills root with its source label (empty dirs included).
    pub skill_roots: Vec<SkillRootInfo>,
}

fn mode_paths(
    mode: home::AgentMode,
    root: &std::path::Path,
    default_root: &std::path::Path,
    workdir: Option<&std::path::Path>,
) -> AgentModePaths {
    let project = workdir.filter(|p| p.is_dir());
    let settings_project = if mode.reads_project() { project } else { None };
    let loaded = crate::agent::settings::load(mode, root, settings_project);
    // The scope comes from the layer itself, not from the index: a coding
    // session now has two project files (`.mcp.json` and `.bnote/settings.json`)
    // and an index would label the second one wrong.
    let layers = crate::agent::settings::file_list(mode, root, settings_project);
    let files = loaded
        .files
        .iter()
        .zip(layers)
        .map(|(file, layer)| SettingsFileInfo {
            path: file.path.to_string_lossy().to_string(),
            exists: file.exists,
            error: file.error.clone(),
            kind: match layer.scope {
                crate::agent::settings::McpScope::User => "mode",
                crate::agent::settings::McpScope::Project => "project",
                crate::agent::settings::McpScope::Local => "local",
            }
            .to_string(),
        })
        .collect();
    let skill_roots =
        crate::agent::skills::roots_for(mode, root, project, &loaded.settings.skill_dirs)
            .into_iter()
            .map(|r| SkillRootInfo {
                exists: r.path.is_dir(),
                path: r.path.to_string_lossy().to_string(),
                source: r.source.to_string(),
            })
            .collect();
    let instructions = home::mode_instructions_file(root);
    AgentModePaths {
        mode: mode.id().to_string(),
        root: root.to_string_lossy().to_string(),
        default_root: default_root.to_string_lossy().to_string(),
        override_path: crate::agent::AgentConfig::load()
            .agent_root(mode)
            .map(|p| p.to_string_lossy().to_string()),
        files,
        instructions_exists: instructions.is_file(),
        instructions: instructions.to_string_lossy().to_string(),
        skills_dir: home::mode_skills_dir(root).to_string_lossy().to_string(),
        skill_roots,
    }
}

pub(super) fn mode_from(value: &str) -> Result<home::AgentMode, String> {
    home::AgentMode::parse(value).ok_or_else(|| format!("INVALID_MODE: {value}"))
}

/// The effective paths of one mode: root, settings files, AGENTS.md, skills
/// roots. Everything the settings page shows about "where things live" comes
/// from here, so the UI cannot disagree with the filesystem.
#[tauri::command]
pub async fn agent_mode_paths(
    state: State<'_, AppState>,
    mode: String,
    workdir: Option<String>,
) -> CmdResult<AgentModePaths> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let root = home::mode_root(mode, vault.as_deref());
        let default_root = home::default_mode_root(mode, vault.as_deref());
        let project = workdir.map(PathBuf::from);
        Ok(mode_paths(mode, &root, &default_root, project.as_deref()))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Resolves one MCP scope's settings file. The frontend names a scope, never a
/// path: a project is always `<project>/.bnote/settings.json`, so this command
/// cannot be turned into an arbitrary file writer.
fn settings_scope_path(
    mode: home::AgentMode,
    vault: Option<&Path>,
    workdir: Option<&Path>,
    scope: &str,
) -> Result<PathBuf, String> {
    match scope {
        "user" => Ok(home::mode_settings_file(&home::mode_root(mode, vault))),
        "project" | "local" => {
            if !mode.reads_project() {
                return Err(format!("INVALID_SCOPE: {} 模式没有项目级设置", mode.id()));
            }
            let project = workdir.ok_or_else(|| "INVALID_WORKDIR: 未打开代码项目".to_string())?;
            if !project.is_dir() {
                return Err(format!("INVALID_WORKDIR: {} 不是目录", project.display()));
            }
            let name = if scope == "project" {
                "settings.json"
            } else {
                "settings.local.json"
            };
            Ok(project.join(".bnote").join(name))
        }
        other => Err(format!("INVALID_SCOPE: {other}")),
    }
}

/// The raw text of one MCP scope's settings file (empty when it does not
/// exist). `user` is the vault's mode file; `project` and `local` are the code
/// project's two files.
#[tauri::command]
pub async fn agent_read_settings_scope(
    state: State<'_, AppState>,
    mode: String,
    workdir: Option<String>,
    scope: String,
) -> CmdResult<String> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let project = workdir.map(PathBuf::from);
        let path = settings_scope_path(mode, vault.as_deref(), project.as_deref(), &scope)?;
        Ok(std::fs::read_to_string(path).unwrap_or_default())
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Writes one MCP scope's settings file after checking it is a JSON object.
#[tauri::command]
pub async fn agent_write_settings_scope(
    state: State<'_, AppState>,
    mode: String,
    workdir: Option<String>,
    scope: String,
    contents: String,
) -> CmdResult<()> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = contents.trim();
        let value: serde_json::Value = if trimmed.is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(trimmed).map_err(|e| format!("INVALID_JSON: {}", e))?
        };
        if !value.is_object() {
            return Err("INVALID_JSON: settings.json must be an object".to_string());
        }
        let project = workdir.map(PathBuf::from);
        let path = settings_scope_path(mode, vault.as_deref(), project.as_deref(), &scope)?;
        if let Some(parent) = path.parent() {
            home::ensure_dir(parent)?;
        }
        std::fs::write(&path, contents)
            .map_err(|e| format!("WRITE_FAILED: {} ({})", path.display(), e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// The raw text of the mode's `settings.json` (empty when it does not exist).
#[tauri::command]
pub async fn agent_read_mode_settings(
    state: State<'_, AppState>,
    mode: String,
) -> CmdResult<String> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let root = home::mode_root(mode, vault.as_deref());
        Ok(std::fs::read_to_string(home::mode_settings_file(&root)).unwrap_or_default())
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Writes the mode's `settings.json` after checking it is a JSON object: a
/// broken file would silently disable permissions and hooks, so it is rejected
/// before it reaches the disk.
#[tauri::command]
pub async fn agent_write_mode_settings(
    state: State<'_, AppState>,
    mode: String,
    contents: String,
) -> CmdResult<()> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = contents.trim();
        let value: serde_json::Value = if trimmed.is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(trimmed).map_err(|e| format!("INVALID_JSON: {}", e))?
        };
        if !value.is_object() {
            return Err("INVALID_JSON: settings.json must be an object".to_string());
        }
        let root = home::mode_root(mode, vault.as_deref());
        home::ensure_dir(&root)?;
        let path = home::mode_settings_file(&root);
        std::fs::write(&path, format!("{}\n", trimmed)).map_err(|e| format!("WRITE_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// The mode's `AGENTS.md` (null when absent).
#[tauri::command]
pub async fn agent_read_mode_instructions(
    state: State<'_, AppState>,
    mode: String,
) -> CmdResult<Option<String>> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let root = home::mode_root(mode, vault.as_deref());
        let path = home::mode_instructions_file(&root);
        if !path.is_file() {
            return Ok(None);
        }
        std::fs::read_to_string(&path)
            .map(Some)
            .map_err(|e| format!("READ_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

#[tauri::command]
pub async fn agent_write_mode_instructions(
    state: State<'_, AppState>,
    mode: String,
    contents: String,
) -> CmdResult<()> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let root = home::mode_root(mode, vault.as_deref());
        home::ensure_dir(&root)?;
        let path = home::mode_instructions_file(&root);
        std::fs::write(&path, contents).map_err(|e| format!("WRITE_FAILED: {}", e))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Moves one mode's configuration root. `None` (or an empty string) restores
/// the vault default. The directory is created so the settings page can write
/// into it immediately.
#[tauri::command]
pub async fn agent_set_mode_root(
    state: State<'_, AppState>,
    mode: String,
    path: Option<String>,
) -> CmdResult<()> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let mut cfg = crate::agent::AgentConfig::load();
        let next = path.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
        if let Some(dir) = &next {
            let dir = PathBuf::from(dir);
            if !dir.is_absolute() {
                return Err(format!("INVALID_PATH: {} is not absolute", dir.display()));
            }
            home::ensure_dir(&dir)?;
        }
        if !cfg.set_agent_root(mode, next.as_deref()) {
            return Ok(());
        }
        cfg.save()?;
        let root = home::mode_root(mode, vault.as_deref());
        home::ensure_dir(&root)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Every output style available for a mode (built-ins first, then the mode
/// root's files, then the code project's files).
#[tauri::command]
pub async fn agent_output_styles(
    state: State<'_, AppState>,
    mode: String,
    project: Option<String>,
) -> CmdResult<Vec<crate::agent::output_style::StyleInfo>> {
    let mode = mode_from(&mode)?;
    let vault = state.vault();
    tauri::async_runtime::spawn_blocking(move || {
        let root = home::mode_root(mode, vault.as_deref());
        let project = project
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .filter(|_| mode.reads_project());
        Ok(
            crate::agent::output_style::discover(Some(&root), project.as_deref())
                .into_iter()
                .map(|style| style.info())
                .collect(),
        )
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bnote-scope-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// Project scopes exist only for the coding mode, and only against a real
    /// directory: the command must never turn a caller-chosen string into a
    /// project settings write.
    #[test]
    fn project_scopes_require_the_coding_mode_and_a_real_workdir() {
        let dir = temp_dir("project");
        let file = dir.join("not-a-dir.txt");
        std::fs::write(&file, "x").expect("file");

        for mode in [home::AgentMode::Study, home::AgentMode::Creative] {
            for scope in ["project", "local"] {
                let err = settings_scope_path(mode, None, Some(&dir), scope)
                    .expect_err("the mode has no project layer");
                assert!(err.starts_with("INVALID_SCOPE"), "{scope}: {err}");
            }
        }

        let err = settings_scope_path(home::AgentMode::Coding, None, None, "project")
            .expect_err("no project is open");
        assert!(err.starts_with("INVALID_WORKDIR"), "{err}");

        let err = settings_scope_path(home::AgentMode::Coding, None, Some(&file), "local")
            .expect_err("a file is not a project");
        assert!(err.starts_with("INVALID_WORKDIR"), "{err}");
        assert!(err.contains("不是目录"), "{err}");

        let err = settings_scope_path(home::AgentMode::Coding, None, Some(&dir), "global")
            .expect_err("unknown scope");
        assert!(err.starts_with("INVALID_SCOPE"), "{err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The two project scopes are two distinct files inside `<project>/.bnote`;
    /// "local" is the gitignored override and must never alias "project".
    #[test]
    fn project_and_local_scopes_name_their_own_file_inside_the_project() {
        let dir = temp_dir("names");
        let project = settings_scope_path(home::AgentMode::Coding, None, Some(&dir), "project")
            .expect("project scope");
        assert_eq!(project, dir.join(".bnote").join("settings.json"));
        let local = settings_scope_path(home::AgentMode::Coding, None, Some(&dir), "local")
            .expect("local scope");
        assert_eq!(local, dir.join(".bnote").join("settings.local.json"));
        assert_ne!(project, local);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
