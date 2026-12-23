//! Session-scoped consent and snapshot frames, plus the pure consent gate.

use super::config::{find_config_app, load_config, remember_app, Access, AppIdentity, Config};
use super::mac;
use super::{Rect, MAX_SNAPSHOTS};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

#[derive(Debug, Clone, Copy)]
pub(super) struct ImageDims {
    pub(super) width: u32,
    pub(super) height: u32,
}

#[derive(Debug, Clone)]
pub(super) struct SnapshotBase {
    pub(super) id: String,
    pub(super) app: AppIdentity,
    pub(super) window_id: u32,
    pub(super) bounds: Rect,
    pub(super) captured_at: Instant,
    pub(super) image: Option<ImageDims>,
}

struct Snapshot {
    base: SnapshotBase,
    nodes: HashMap<u32, mac::ax::AxNode>,
}

#[derive(Default)]
pub(super) struct SessionInner {
    pub(super) app_grants: BTreeSet<String>,
    pub(super) system_input_granted: bool,
    snapshots: HashMap<String, Snapshot>,
    snapshot_order: Vec<String>,
    seq: u64,
}

/// Session-scoped grants and snapshot frames. Subagents never receive one.
#[derive(Default)]
pub struct SessionState {
    inner: Mutex<SessionInner>,
}

impl SessionState {
    pub fn new() -> Self {
        Self::default()
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, SessionInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn snapshot_base(&self, id: &str) -> Option<SnapshotBase> {
        self.lock().snapshots.get(id).map(|s| s.base.clone())
    }

    pub(super) fn snapshot_node(&self, id: &str, element_id: u32) -> Option<mac::ax::AxNode> {
        self.lock()
            .snapshots
            .get(id)
            .and_then(|s| s.nodes.get(&element_id).cloned())
    }

    pub(super) fn insert_snapshot(
        &self,
        app: AppIdentity,
        window_id: u32,
        bounds: Rect,
        image: Option<ImageDims>,
        nodes: HashMap<u32, mac::ax::AxNode>,
    ) -> String {
        let mut inner = self.lock();
        inner.seq += 1;
        let id = format!("c{}", inner.seq);
        // A new frame for a window supersedes older frames for that window:
        // element refs must never point through a stale observation.
        let stale: Vec<String> = inner
            .snapshots
            .iter()
            .filter(|(_, snap)| snap.base.app.pid == app.pid && snap.base.window_id == window_id)
            .map(|(key, _)| key.clone())
            .collect();
        for key in stale {
            inner.snapshots.remove(&key);
            inner.snapshot_order.retain(|k| k != &key);
        }
        let base = SnapshotBase {
            id: id.clone(),
            app,
            window_id,
            bounds,
            captured_at: Instant::now(),
            image,
        };
        inner.snapshots.insert(id.clone(), Snapshot { base, nodes });
        inner.snapshot_order.push(id.clone());
        while inner.snapshot_order.len() > MAX_SNAPSHOTS {
            if let Some(oldest) = inner.snapshot_order.first().cloned() {
                inner.snapshot_order.remove(0);
                inner.snapshots.remove(&oldest);
            }
        }
        id
    }
}

#[derive(Debug, Clone)]
pub(super) struct GateTarget {
    pub(super) action: String,
    pub(super) app: Option<AppIdentity>,
    pub(super) system_input: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    Deny(String),
    Ask {
        app: Option<AppIdentity>,
        system_input: bool,
    },
}

pub(super) fn resolve_target_inner(inner: &SessionInner, input: &Value) -> Option<GateTarget> {
    let action = input["action"].as_str()?.trim().to_lowercase();
    let system_input = input["use_system_input"].as_bool().unwrap_or(false)
        && matches!(
            action.as_str(),
            "click" | "type" | "key" | "scroll" | "drag"
        );
    match action.as_str() {
        "list_apps" => Some(GateTarget {
            action,
            app: None,
            system_input: false,
        }),
        "snapshot" | "list_windows" | "activate" => {
            let spec = input["app"].as_str()?.trim();
            if spec.is_empty() {
                return None;
            }
            let app = mac::apps::resolve_app(spec).ok()?;
            Some(GateTarget {
                action,
                app: Some(AppIdentity {
                    bundle_id: app.bundle_id,
                    name: app.name,
                    pid: app.pid,
                }),
                system_input: false,
            })
        }
        "launch" => {
            let bundle = input["bundle_id"]
                .as_str()
                .or_else(|| input["app"].as_str())?
                .trim();
            if bundle.is_empty() {
                return None;
            }
            let app = mac::apps::resolve_app(bundle).ok();
            let (bundle_id, name) = match app {
                Some(a) => (a.bundle_id, a.name),
                None => (bundle.to_string(), bundle.to_string()),
            };
            Some(GateTarget {
                action,
                app: Some(AppIdentity {
                    bundle_id,
                    name,
                    pid: 0,
                }),
                system_input: false,
            })
        }
        "click" | "type" | "key" | "scroll" | "drag" => {
            let id = input["snapshot_id"].as_str()?;
            let app = inner.snapshots.get(id).map(|s| s.base.app.clone())?;
            Some(GateTarget {
                action,
                app: Some(app),
                system_input,
            })
        }
        _ => Some(GateTarget {
            action,
            app: None,
            system_input: false,
        }),
    }
}

/// Pure consent evaluation over an already-resolved target. Kept separate from
/// the snapshot/app lookup so every boundary can be tested without TCC.
pub(super) fn evaluate_gate(
    config: &Config,
    session: Option<&SessionInner>,
    target: Option<GateTarget>,
) -> GateDecision {
    if !config.enabled {
        return GateDecision::Deny(
            "PERMISSION_DENIED: Computer Use is disabled. Turn it on in Settings → Agent → Computer Use."
                .into(),
        );
    }
    let Some(session) = session else {
        return GateDecision::Deny("PERMISSION_DENIED: subagents cannot use Computer Use.".into());
    };
    let Some(target) = target else {
        // Malformed input or a missing snapshot: let the executor return the
        // precise validation error without recording any grant.
        return GateDecision::Allow;
    };
    if target.action == "list_apps" {
        return GateDecision::Allow;
    }
    let Some(app) = target.app.as_ref() else {
        return GateDecision::Allow;
    };
    let persistent = find_config_app(config, &app.bundle_id);
    if persistent.is_some_and(|grant| grant.decision == Access::Deny) {
        return GateDecision::Deny(format!(
            "PERMISSION_DENIED: application {} is denied in Computer Use settings.",
            app.name
        ));
    }
    let app_allowed = persistent.is_some_and(|grant| grant.decision == Access::Allow)
        || session
            .app_grants
            .iter()
            .any(|b| b.eq_ignore_ascii_case(&app.bundle_id));
    if target.system_input && !config.allow_system_input {
        return GateDecision::Deny(
            "PERMISSION_DENIED: system input is off by default. Enable 'Allow system input' in Settings → Agent → Computer Use, then confirm again in the session.".into(),
        );
    }
    let system_needs_consent = target.system_input && !session.system_input_granted;
    if !app_allowed || system_needs_consent {
        return GateDecision::Ask {
            app: Some(app.clone()),
            system_input: target.system_input && system_needs_consent,
        };
    }
    GateDecision::Allow
}

pub(super) fn execution_authorized(
    config: &Config,
    inner: &SessionInner,
    target: Option<GateTarget>,
) -> Result<(), String> {
    if !config.enabled {
        return Err("PERMISSION_DENIED: Computer Use is disabled.".into());
    }
    let Some(target) = target else {
        return Ok(());
    };
    if target.action == "list_apps" {
        return Ok(());
    }
    let Some(app) = target.app.as_ref() else {
        return Ok(());
    };
    let persistent = find_config_app(config, &app.bundle_id);
    if persistent.is_some_and(|grant| grant.decision == Access::Deny) {
        return Err(format!(
            "PERMISSION_DENIED: application {} is denied in settings.",
            app.name
        ));
    }
    let app_allowed = persistent.is_some_and(|grant| grant.decision == Access::Allow)
        || inner
            .app_grants
            .iter()
            .any(|b| b.eq_ignore_ascii_case(&app.bundle_id));
    if !app_allowed {
        return Err(format!(
            "PERMISSION_DENIED: application {} is not authorized; call again to request approval.",
            app.name
        ));
    }
    if target.system_input && !config.allow_system_input {
        return Err("PERMISSION_DENIED: system input is not enabled in settings.".into());
    }
    if target.system_input && !inner.system_input_granted {
        return Err("PERMISSION_DENIED: system input is not granted in this session; call again to confirm.".into());
    }
    Ok(())
}

/// Gate called by the agent loop before executing `Computer`.
pub fn gate(session: Option<&Arc<SessionState>>, input: &Value) -> GateDecision {
    let config = match load_config() {
        Ok(config) => config,
        Err(error) => return GateDecision::Deny(error),
    };
    let Some(session) = session else {
        return evaluate_gate(&config, None, None);
    };
    let inner = session.lock();
    let target = resolve_target_inner(&inner, input);
    evaluate_gate(&config, Some(&inner), target)
}

/// Records the user's approval. Session grants are always written; a
/// persistent app grant only when the card's "always allow" was chosen.
/// System-input approval is session-scoped and never persisted.
pub fn confirm(session: Option<&Arc<SessionState>>, input: &Value, remember: bool) {
    let Some(session) = session else {
        return;
    };
    let target = {
        let inner = session.lock();
        resolve_target_inner(&inner, input)
    };
    let Some(target) = target else {
        return;
    };
    {
        let mut inner = session.lock();
        if let Some(app) = target.app.as_ref() {
            if target.action != "list_apps" {
                inner.app_grants.insert(app.bundle_id.clone());
            }
        }
        if target.system_input {
            inner.system_input_granted = true;
        }
    }
    if !remember {
        return;
    }
    let Some(app) = target.app else {
        return;
    };
    if target.action == "list_apps" {
        return;
    }
    if let Err(error) = remember_app(&app) {
        eprintln!("computer-use: failed to persist app grant: {error}");
    }
}
