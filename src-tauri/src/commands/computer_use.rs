//! Computer Use settings commands: the single writer of
//! `~/.bnote/computer-use.json` and the native permission status.

use super::CmdResult;
use crate::computer_use;
use serde_json::{json, Value};

fn status() -> Value {
    computer_use::status_payload()
}

#[tauri::command]
pub fn computer_use_status() -> CmdResult<Value> {
    Ok(status())
}

#[tauri::command]
pub fn computer_use_set_enabled(enabled: bool) -> CmdResult<Value> {
    computer_use::update_config(|config| config.enabled = enabled)
}

#[tauri::command]
pub fn computer_use_set_allow_system_input(enabled: bool) -> CmdResult<Value> {
    computer_use::update_config(|config| config.allow_system_input = enabled)
}

#[tauri::command]
pub fn computer_use_set_app_decision(
    bundle_id: String,
    name: String,
    decision: String,
) -> CmdResult<Value> {
    let bundle_id = bundle_id.trim().to_string();
    if bundle_id.is_empty() {
        return Err("INVALID_ARGUMENT: bundle_id 不能为空".into());
    }
    match decision.as_str() {
        "allow" | "deny" => {
            let access = if decision == "allow" {
                computer_use::Access::Allow
            } else {
                computer_use::Access::Deny
            };
            computer_use::update_config(|config| {
                let key = config
                    .apps
                    .keys()
                    .find(|key| key.eq_ignore_ascii_case(&bundle_id))
                    .cloned()
                    .unwrap_or_else(|| bundle_id.clone());
                config.apps.insert(
                    key,
                    computer_use::AppGrant {
                        name: if name.trim().is_empty() {
                            bundle_id.clone()
                        } else {
                            name.trim().to_string()
                        },
                        decision: access,
                    },
                );
            })
        }
        "revoke" => computer_use::update_config(|config| {
            config
                .apps
                .retain(|key, _| !key.eq_ignore_ascii_case(&bundle_id));
        }),
        other => Err(format!(
            "INVALID_ARGUMENT: decision 必须是 allow / deny / revoke，收到 {other}"
        )),
    }
}

#[tauri::command]
pub fn computer_use_revoke_app(bundle_id: String) -> CmdResult<Value> {
    computer_use::update_config(|config| {
        config
            .apps
            .retain(|key, _| !key.eq_ignore_ascii_case(&bundle_id));
    })
}

/// Triggers the native consent sheet for `kind` (`accessibility` or
/// `screenRecording`) and returns the refreshed status. The settings page then
/// opens the matching System Settings pane.
#[tauri::command]
pub fn computer_use_request_permission(kind: String) -> CmdResult<Value> {
    computer_use::mac::request_permission(&kind)?;
    Ok(status())
}

/// Status shape documented for the settings page and contract tests.
#[allow(dead_code)]
pub fn empty_status() -> Value {
    json!({
        "enabled": false,
        "allowSystemInput": false,
        "apps": [],
        "accessibility": false,
        "screenRecording": false,
        "platform": "macos",
        "configError": null,
    })
}
