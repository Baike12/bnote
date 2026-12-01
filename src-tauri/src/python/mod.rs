//! Python embedded in markdown: project resolution, configuration, interpreter
//! resolution.
//!
//! Project model: the first-level folder under the vault root that holds a
//! note is a Python project (when the note lies directly in the vault root,
//! the vault root itself is the project). The `.venv` and `pyproject.toml` under
//! the project root together with `uv` on the PATH determine the runtime
//! environment (see [`runner::resolve_env`]). The per-project configuration is
//! persisted in `<vault>/.bnote/python.json`, indexed by the first-level
//! directory name.

pub mod lsp;
pub mod runner;
pub mod uvenv;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The Python settings of one project. A missing field means the value is
/// auto-detected.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectConfig {
    /// The language server: "off" (the default) or "ty".
    #[serde(rename = "lsp", skip_serializing_if = "Option::is_none")]
    pub lsp: Option<String>,
    /// An explicit interpreter override (an absolute path).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub python: Option<String>,
    /// An explicit override of the ty executable (a path or a command name on
    /// the PATH).
    #[serde(rename = "tyPath", skip_serializing_if = "Option::is_none")]
    pub ty_path: Option<String>,
}

/// The overall structure of `<vault>/.bnote/python.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PythonConfig {
    /// key = the first-level directory name in the vault.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub projects: std::collections::BTreeMap<String, ProjectConfig>,
}

impl PythonConfig {
    pub fn project(&self, name: &str) -> ProjectConfig {
        self.projects.get(name).cloned().unwrap_or_default()
    }
}

/// The result of locating the project.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectRef {
    pub root: PathBuf,
    /// The first-level directory name in the vault; empty when the note lies
    /// directly in the vault root (or in a hidden directory).
    pub name: String,
}

/// The first-level directory holding the note is the project root; hidden
/// directories (.bnote/.trash…) and notes directly in the vault root both
/// belong to the vault root, so a configuration directory is never mistaken
/// for a project.
pub fn resolve_project(vault: &Path, md_path: &Path) -> Result<ProjectRef, String> {
    let vault_c = vault.canonicalize().unwrap_or_else(|_| vault.to_path_buf());
    let file = md_path
        .canonicalize()
        .unwrap_or_else(|_| crate::commands::normalize(md_path));
    let rel = file.strip_prefix(&vault_c).map_err(|_| {
        format!(
            "FORBIDDEN: {} is outside the vault {}",
            md_path.display(),
            vault_c.display()
        )
    })?;
    let comps: Vec<_> = rel.components().collect();
    // The note lies directly in the vault root (rel has only the note itself)
    // → the project is the vault.
    if comps.len() <= 1 {
        return Ok(ProjectRef {
            root: vault_c,
            name: String::new(),
        });
    }
    let first = comps[0].as_os_str().to_string_lossy().to_string();
    if first.starts_with('.') {
        return Ok(ProjectRef {
            root: vault_c,
            name: String::new(),
        });
    }
    Ok(ProjectRef {
        root: vault_c.join(&first),
        name: first,
    })
}

pub fn config_path(vault: &Path) -> PathBuf {
    vault.join(".bnote").join("python.json")
}

pub fn load_config(vault: &Path) -> PythonConfig {
    match std::fs::read_to_string(config_path(vault)) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => PythonConfig::default(),
    }
}

pub fn save_config(vault: &Path, config: &PythonConfig) -> Result<(), String> {
    let path = config_path(vault);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("WRITE_FAILED: {}", e))?;
    }
    let body =
        serde_json::to_string_pretty(config).map_err(|e| format!("SERIALIZE_FAILED: {}", e))?;
    std::fs::write(&path, body + "\n").map_err(|e| format!("WRITE_FAILED: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("bnote-py-test-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn nested_note_uses_first_level_folder_as_project() {
        let vault = tmpdir("proj");
        let note = vault.join("ml-notes").join("sub").join("a.md");
        std::fs::create_dir_all(note.parent().unwrap()).unwrap();
        std::fs::write(&note, "").unwrap();
        let p = resolve_project(&vault, &note).unwrap();
        // resolve_project returns the canonicalized path (on macOS /tmp is a
        // symlink to /private/tmp), so the expected value is canonicalized
        // too.
        let expect_root = vault.canonicalize().unwrap().join("ml-notes");
        assert_eq!(p.root, expect_root);
        assert_eq!(p.name, "ml-notes");
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn root_note_and_hidden_dirs_belong_to_vault_root() {
        let vault = tmpdir("root");
        let vault_c = vault.canonicalize().unwrap();
        let note = vault.join("a.md");
        std::fs::write(&note, "").unwrap();
        let p = resolve_project(&vault, &note).unwrap();
        assert_eq!(p.root, vault_c);
        assert_eq!(p.name, "");

        let hidden = vault.join(".bnote").join("keybindings.json");
        std::fs::create_dir_all(hidden.parent().unwrap()).unwrap();
        std::fs::write(&hidden, "").unwrap();
        let p = resolve_project(&vault, &hidden).unwrap();
        assert_eq!(p.root, vault_c);
        assert_eq!(p.name, "");
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn outside_vault_is_rejected() {
        let vault = tmpdir("vault-o");
        let other = tmpdir("other-o");
        let note = other.join("a.md");
        std::fs::write(&note, "").unwrap();
        assert!(resolve_project(&vault, &note).is_err());
        let _ = std::fs::remove_dir_all(&vault);
        let _ = std::fs::remove_dir_all(&other);
    }

    #[test]
    fn config_roundtrip() {
        let vault = tmpdir("cfg");
        let mut cfg = PythonConfig::default();
        cfg.projects.insert(
            "ml-notes".into(),
            ProjectConfig {
                lsp: Some("ty".into()),
                python: None,
                ty_path: None,
            },
        );
        save_config(&vault, &cfg).unwrap();
        let loaded = load_config(&vault);
        assert_eq!(loaded, cfg);
        assert_eq!(loaded.project("ml-notes").lsp.as_deref(), Some("ty"));
        assert_eq!(loaded.project("missing"), ProjectConfig::default());
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn missing_config_file_is_default() {
        let vault = tmpdir("cfg-missing");
        assert_eq!(load_config(&vault), PythonConfig::default());
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn an_explicit_ty_path_wins_verbatim_over_the_venv() {
        let root = tmpdir("ty-config");
        let bin = root.join(".venv").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("python"), "").unwrap();
        std::fs::write(bin.join("ty"), "").unwrap();
        let cfg = ProjectConfig {
            lsp: None,
            python: None,
            ty_path: Some("  /opt/custom/ty  ".into()),
        };
        assert_eq!(
            lsp::find_ty(&root, &cfg).unwrap(),
            "/opt/custom/ty",
            "a configured path is trimmed and trusted without an existence check"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_project_venv_ty_is_preferred_to_the_path() {
        let root = tmpdir("ty-venv");
        let bin = root.join(".venv").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("python"), "").unwrap();
        let ty = bin.join("ty");
        std::fs::write(&ty, "").unwrap();
        let found = lsp::find_ty(&root, &ProjectConfig::default()).expect("venv ty");
        assert_eq!(
            PathBuf::from(found),
            ty,
            "the project's own ty beats whatever is on PATH"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_blank_ty_override_does_not_shadow_the_venv() {
        let root = tmpdir("ty-blank");
        let bin = root.join(".venv").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("python"), "").unwrap();
        let ty = bin.join("ty");
        std::fs::write(&ty, "").unwrap();
        let cfg = ProjectConfig {
            lsp: None,
            python: None,
            ty_path: Some("   ".into()),
        };
        assert_eq!(
            PathBuf::from(lsp::find_ty(&root, &cfg).expect("venv ty")),
            ty,
            "whitespace-only configuration is not a path"
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
