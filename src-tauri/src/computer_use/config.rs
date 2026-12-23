//! Persistent Computer Use configuration (`~/.bnote/computer-use.json`).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppGrant {
    pub name: String,
    pub decision: Access,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub enabled: bool,
    pub allow_system_input: bool,
    pub apps: BTreeMap<String, AppGrant>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            allow_system_input: false,
            apps: BTreeMap::new(),
        }
    }
}

pub fn config_path() -> PathBuf {
    crate::agent::home::home_dir().join("computer-use.json")
}

pub fn load_config_at(path: &Path) -> Result<Config, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| {
            format!(
                "CONFIG_INVALID: {} is not valid configuration: {e}",
                path.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(format!("CONFIG_READ_FAILED: {}: {e}", path.display())),
    }
}

pub fn save_config_at(path: &Path, config: &Config) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("CONFIG_WRITE_FAILED: {}: {e}", parent.display()))?;
    }
    let body =
        serde_json::to_string_pretty(config).map_err(|e| format!("CONFIG_WRITE_FAILED: {e}"))?;
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, body.as_bytes())
        .map_err(|e| format!("CONFIG_WRITE_FAILED: {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("CONFIG_WRITE_FAILED: {}: {e}", path.display()))
}

pub fn load_config() -> Result<Config, String> {
    load_config_at(&config_path())
}

/// Whether the Computer tool should exist at all for the next request. A
/// malformed file behaves as off, matching the gate's safe default.
pub fn is_enabled() -> bool {
    load_config_report().0.enabled
}

pub fn save_config(config: &Config) -> Result<(), String> {
    save_config_at(&config_path(), config)
}

/// `(config, error)` for the settings page: a malformed file behaves as the
/// safe default (disabled) and surfaces the parse error instead of hiding it.
pub fn load_config_report() -> (Config, Option<String>) {
    match load_config() {
        Ok(config) => (config, None),
        Err(error) => (Config::default(), Some(error)),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppIdentity {
    pub bundle_id: String,
    pub name: String,
    pub pid: i32,
}

pub(super) fn find_config_app<'a>(config: &'a Config, bundle_id: &str) -> Option<&'a AppGrant> {
    config
        .apps
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(bundle_id))
        .map(|(_, grant)| grant)
}

pub(super) fn remember_app(app: &AppIdentity) -> Result<(), String> {
    let mut config = load_config()?;
    let key = config
        .apps
        .keys()
        .find(|key| key.eq_ignore_ascii_case(&app.bundle_id))
        .cloned()
        .unwrap_or_else(|| app.bundle_id.clone());
    config.apps.insert(
        key,
        AppGrant {
            name: app.name.clone(),
            decision: Access::Allow,
        },
    );
    save_config(&config)
}
