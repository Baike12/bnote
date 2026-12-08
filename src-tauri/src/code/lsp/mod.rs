//! Language servers for code projects: spawn one process per language, forward
//! requests on demand, push diagnostics back to the front end.
//!
//! ## Where the configuration comes from
//!
//! Three layers, each overriding the previous one:
//!
//! 1. **built-in defaults** — which server to use for a common language and how
//!    to start it (see [`builtin_server`]);
//! 2. **global overrides** — what the user configured in the settings (the
//!    front end passes this layer in);
//! 3. **project overrides** — `<project root>/.agents/lsp.json`, which travels
//!    with the repository and is shared by the team.
//!
//! The shape of the project file:
//!
//! ```json
//! {
//!   "languages": {
//!     "typescript": { "command": "typescript-language-server", "args": ["--stdio"] },
//!     "go": { "command": "gopls", "args": [] }
//!   },
//!   "disabled": ["python"]
//! }
//! ```
//!
//! ## One manager per project, one process per language
//!
//! Every project owns an [`LspManager`] that holds one client per language. The
//! same language never spawns two processes (concurrent first requests each
//! spawn one, the map is re-checked before insertion and only the live one
//! survives).
//!
//! ## The documents are real files
//!
//! Unlike the Python chain embedded in markdown, the `didOpen` here carries the
//! content of a real file on disk and its URI is that file's file:// URI, so the
//! server can read it back from disk.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

use crate::lsp::client::{LspClient, LspSink, ServerSpec};
use crate::lsp::{decode_uri_path, path_to_uri, BoxFuture};

/// How to start a language server.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ServerConfig {
    /// The executable name or an absolute path.
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    /// The `initializationOptions` of the initialize request.
    pub init_options: Value,
}

/// The shape of `<project root>/.agents/lsp.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectLspConfig {
    /// Language → server configuration.
    pub languages: HashMap<String, ServerConfig>,
    /// Languages explicitly turned off (even when a default configuration exists).
    pub disabled: Vec<String>,
}

/// Built-in defaults: which language server a common language uses.
///
/// The arguments are **measured startup invocations**, not guesses:
/// - `typescript-language-server` needs `--stdio`;
/// - the subcommand of `ty` is `server` (not `--stdio`);
/// - `rust-analyzer` speaks stdio when run directly.
pub fn builtin_server(language: &str) -> Option<ServerConfig> {
    let (command, args): (&str, &[&str]) = match language {
        "typescript" | "typescriptreact" | "javascript" | "javascriptreact" => {
            ("typescript-language-server", &["--stdio"])
        }
        "rust" => ("rust-analyzer", &[]),
        "go" => ("gopls", &[]),
        "python" => ("ty", &["server"]),
        "json" => ("vscode-json-language-server", &["--stdio"]),
        "html" => ("vscode-html-language-server", &["--stdio"]),
        "css" | "scss" | "less" => ("vscode-css-language-server", &["--stdio"]),
        "yaml" => ("yaml-language-server", &["--stdio"]),
        "sql" => ("sqls", &[]),
        "lua" => ("lua-language-server", &[]),
        "shellscript" => ("bash-language-server", &["start"]),
        _ => return None,
    };
    Some(ServerConfig {
        command: command.to_string(),
        args: args.iter().map(|s| s.to_string()).collect(),
        env: HashMap::new(),
        init_options: Value::Null,
    })
}

/// Reads the project's `.agents/lsp.json`; a missing or broken file counts as
/// absent (one config file must not keep the whole project from opening).
pub fn load_project_config(root: &Path) -> ProjectLspConfig {
    let path = root.join(".agents").join("lsp.json");
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => ProjectLspConfig::default(),
    }
}

/// The result of merging the three configuration layers.
#[derive(Debug, Clone)]
pub struct ResolvedServer {
    pub config: ServerConfig,
    /// Turned off by the project configuration.
    pub disabled: bool,
}

/// Merge: built-in defaults < global overrides < project overrides.
///
/// `global` is the layer the front end reads from the settings (given per
/// language); the project file is read by this function itself. `None` means
/// the language has no usable server (the front end then shows no LSP entry
/// points for it).
///
/// `rel_path` is the file the server is resolved for: a Python venv is taken
/// from **that file's subproject**, not from the project root (see
/// [`server_root`]). An empty path means "the project root itself".
pub fn resolve_server(
    root: &Path,
    language: &str,
    rel_path: &str,
    global: Option<&ServerConfig>,
) -> Option<ResolvedServer> {
    let project = load_project_config(root);
    if project.disabled.iter().any(|d| d == language) {
        return Some(ResolvedServer {
            config: ServerConfig::default(),
            disabled: true,
        });
    }
    let mut config = builtin_server(language)?;
    if let Some(g) = global {
        config = merge(config, g);
    }
    if let Some(p) = project.languages.get(language) {
        config = merge(config, p);
    }
    if language == "python" {
        apply_python_venv(&server_root(root, language, rel_path), &mut config);
    }
    Some(ResolvedServer {
        config,
        disabled: false,
    })
}

/// The workspace root the language server serving `rel_path` should use.
///
/// Every language except Python has one server per project: the project root is
/// the workspace (`rootUri`, cwd) and the sandbox rule already bounds it.
///
/// Python is the exception, because **the environment belongs to the
/// subproject, not to the folder the user opened**. A course repository holds
/// several assignments, each with its own `.venv`; opening the repository has
/// to serve all of them, and one `VIRTUAL_ENV` per process cannot. So
/// `rel_path` resolves to the nearest ancestor of the file (its own directory
/// first, the project root last) that holds a venv or a Python manifest, and
/// the manager keeps one server per (language, workspace root) — the same
/// shape Zed uses (manifest root per subproject + one server per toolchain).
pub fn server_root(root: &Path, language: &str, rel_path: &str) -> PathBuf {
    if language != "python" {
        return root.to_path_buf();
    }
    let rel = Path::new(rel_path);
    // A document outside the project (a jump target the server reported) owns
    // no workspace: `join` on an absolute path would drop the root and walk
    // into `node_modules` looking for a venv.
    if rel.is_absolute() {
        return root.to_path_buf();
    }
    let mut current = rel.parent();
    while let Some(rel_dir) = current {
        let abs = if rel_dir.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(rel_dir)
        };
        if find_python_venv(&abs).is_some() || is_python_project(&abs) {
            return abs;
        }
        current = rel_dir.parent();
    }
    root.to_path_buf()
}

/// Manifest files that mark the root of a Python (sub)project.
const PYTHON_MANIFESTS: &[&str] = &[
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
];

fn is_python_project(dir: &Path) -> bool {
    PYTHON_MANIFESTS.iter().any(|m| dir.join(m).is_file())
}

/// The interpreter inside a venv (`bin/python` / `bin/python3`).
fn venv_interpreter(venv: &Path) -> Option<PathBuf> {
    ["bin/python", "bin/python3"]
        .iter()
        .map(|p| venv.join(p))
        .find(|p| p.is_file())
}

/// The virtual environment of a Python (sub)project: `.venv` / `venv` under
/// the given directory (only counted when it holds an interpreter).
///
/// The caller passes the **subproject root** (see [`server_root`]), so the
/// lookup itself stays one directory deep — the same rule as Zed's Python
/// extension. `bin/python` has to exist, otherwise it is just a directory with
/// the same name.
pub fn find_python_venv(root: &Path) -> Option<PathBuf> {
    [".venv", "venv"]
        .iter()
        .map(|name| root.join(name))
        .find(|dir| venv_interpreter(dir).is_some())
}

/// Hand the venv to the language server: **`VIRTUAL_ENV` + `PATH` with bin
/// prepended**.
///
/// ty / pyright / pylsp all pick the interpreter from these two variables
/// (not from the presence of a `.venv` directory in the project root), so they
/// have to be injected into the child process environment. The env the user
/// configured explicitly wins (`entry` does not overwrite an existing key, and
/// the `PATH` entry is only added when the configuration has none).
fn apply_python_venv(root: &Path, config: &mut ServerConfig) {
    let Some(venv) = find_python_venv(root) else {
        return;
    };
    let bin = venv.join("bin");
    config
        .env
        .entry("VIRTUAL_ENV".to_string())
        .or_insert_with(|| venv.to_string_lossy().to_string());
    if !config.env.contains_key("PATH") {
        let base = std::env::var("PATH").unwrap_or_default();
        let mut paths = vec![bin];
        paths.extend(std::env::split_paths(&base));
        if let Ok(joined) = std::env::join_paths(paths) {
            config
                .env
                .insert("PATH".to_string(), joined.to_string_lossy().to_string());
        }
    }
}

/// Merges two configurations: the non-empty fields of the second override the
/// first.
fn merge(mut base: ServerConfig, over: &ServerConfig) -> ServerConfig {
    if !over.command.trim().is_empty() {
        base.command = over.command.clone();
    }
    if !over.args.is_empty() {
        base.args = over.args.clone();
    }
    for (k, v) in &over.env {
        base.env.insert(k.clone(), v.clone());
    }
    if !over.init_options.is_null() {
        base.init_options = over.init_options.clone();
    }
    base
}

/// One language server instance: its language plus the workspace root it was
/// started in (the project root for every language but Python, the subproject
/// for Python — see [`server_root`]).
type ClientKey = (String, PathBuf);

mod manager;
#[cfg(test)]
mod tests;

pub use manager::*;
