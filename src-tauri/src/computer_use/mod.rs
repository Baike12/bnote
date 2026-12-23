//! Computer Use: per-app consent, snapshots bound to window geometry, and the
//! single model-facing `Computer` tool over the macOS native backend.

mod actions;
mod config;
mod input_actions;
pub mod mac;
mod state;
#[cfg(test)]
mod tests;

pub use actions::execute;
pub use config::{
    config_path, is_enabled, load_config, load_config_at, load_config_report, save_config,
    save_config_at, Access, AppGrant, AppIdentity, Config,
};
pub use state::{confirm, gate, GateDecision, SessionState};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

const SNAPSHOT_TTL: Duration = Duration::from_secs(300);
const MAX_SNAPSHOTS: usize = 6;
const DEFAULT_MAX_ELEMENTS: usize = 120;
const MAX_MAX_ELEMENTS: usize = 250;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

/// Model-facing schema; also registered in `tools::schemas`.
pub fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": ["list_apps", "list_windows", "snapshot", "activate", "launch", "click", "type", "key", "scroll", "drag"], "description": "Operation to perform"},
            "app": {"type": "string", "description": "Bundle id or app name (for snapshot/list_windows/activate/launch fallback)"},
            "bundle_id": {"type": "string", "description": "launch: bundle id such as com.apple.TextEdit"},
            "window_id": {"type": "integer", "description": "snapshot: choose a window from list_windows; omit for the frontmost window"},
            "include_ax": {"type": "boolean", "description": "snapshot: include the accessibility tree (default true)"},
            "include_screenshot": {"type": "boolean", "description": "snapshot: attach a window screenshot (default true; requires a vision model and screen recording permission)"},
            "max_elements": {"type": "integer", "description": "snapshot: AX element cap 1..250 (default 120)"},
            "snapshot_id": {"type": "string", "description": "ID returned by snapshot; binds actions to that observation"},
            "element_id": {"type": "integer", "description": "Action target [eN] inside the snapshot"},
            "x": {"type": "number", "description": "Horizontal coordinate in the attached snapshot image pixels (0 = left)"},
            "y": {"type": "number", "description": "Vertical coordinate in the attached snapshot image pixels (0 = top)"},
            "from_x": {"type": "number", "description": "drag start x in snapshot image pixels"},
            "from_y": {"type": "number", "description": "drag start y in snapshot image pixels"},
            "to_x": {"type": "number", "description": "drag end x in snapshot image pixels"},
            "to_y": {"type": "number", "description": "drag end y in snapshot image pixels"},
            "button": {"type": "string", "enum": ["left", "right", "middle"], "description": "click: mouse button (default left)"},
            "click_count": {"type": "integer", "description": "click: 1, 2 or 3 (left only; default 1)"},
            "modifiers": {"type": "array", "items": {"type": "string"}, "description": "click: modifier keys such as cmd/ctrl/alt/shift"},
            "text": {"type": "string", "description": "type: text to enter"},
            "clear": {"type": "boolean", "description": "type with element_id: replace the field value instead of inserting (default false)"},
            "keys": {"type": "string", "description": "key: chord such as cmd+c, return, cmd+shift+t, cmd++ (plus key: use plus)"},
            "direction": {"type": "string", "enum": ["up", "down", "left", "right"], "description": "scroll: direction"},
            "amount": {"type": "integer", "description": "scroll: lines 1..10 (default 3)"},
            "duration_ms": {"type": "integer", "description": "drag: duration 50..2000 ms (default 300)"},
            "use_system_input": {"type": "boolean", "description": "Use system-wide pointer/keyboard instead of process-directed delivery; requires the settings switch and a session grant, and the target app must be frontmost"}
        },
        "required": ["action"]
    })
}

// ---- settings/status helpers used by commands --------------------------------

pub fn status_payload() -> Value {
    let (config, error) = load_config_report();
    let platform = mac::status();
    let apps: Vec<Value> = config
        .apps
        .iter()
        .map(|(bundle_id, grant)| {
            json!({
                "bundleId": bundle_id,
                "name": grant.name,
                "decision": match grant.decision { Access::Allow => "allow", Access::Deny => "deny" },
            })
        })
        .collect();
    json!({
        "enabled": config.enabled,
        "allowSystemInput": config.allow_system_input,
        "apps": apps,
        "accessibility": platform.accessibility,
        "screenRecording": platform.screen_recording,
        "platform": "macos",
        "configError": error,
    })
}

pub fn update_config(change: impl FnOnce(&mut Config)) -> Result<Value, String> {
    let mut config = load_config()?;
    change(&mut config);
    save_config(&config)?;
    Ok(status_payload())
}
