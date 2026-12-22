use super::actions::{map_image_point, rect_close};
use super::config::{load_config_at, save_config_at, Access, AppGrant, AppIdentity, Config};
use super::state::{evaluate_gate, execution_authorized, GateTarget, ImageDims, SessionInner};
use super::{confirm, gate, GateDecision, Rect};
use std::collections::BTreeMap;

fn app() -> AppIdentity {
    AppIdentity {
        bundle_id: "com.example.App".into(),
        name: "Example".into(),
        pid: 42,
    }
}

fn target(system_input: bool) -> GateTarget {
    GateTarget {
        action: "snapshot".into(),
        app: Some(app()),
        system_input,
    }
}

fn enabled_config() -> Config {
    Config {
        enabled: true,
        allow_system_input: false,
        apps: BTreeMap::new(),
    }
}

#[test]
fn config_defaults_off_and_round_trips() {
    let dir = std::env::temp_dir().join(format!("bnote-cu-{}", std::process::id()));
    let path = dir.join("computer-use.json");
    let _ = std::fs::remove_file(&path);
    let default = load_config_at(&path).expect("missing file is default");
    assert!(!default.enabled);
    let mut config = default;
    config.enabled = true;
    config.apps.insert(
        "com.example.App".into(),
        AppGrant {
            name: "Example".into(),
            decision: Access::Allow,
        },
    );
    save_config_at(&path, &config).expect("save");
    assert_eq!(load_config_at(&path).expect("load"), config);
    std::fs::write(&path, "{not json").expect("corrupt");
    assert!(load_config_at(&path)
        .unwrap_err()
        .starts_with("CONFIG_INVALID"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gate_requires_enable_session_and_app_consent() {
    let inner = SessionInner::default();
    assert!(matches!(
        evaluate_gate(&Config::default(), Some(&inner), Some(target(false))),
        GateDecision::Deny(_)
    ));
    assert!(matches!(
        evaluate_gate(&enabled_config(), None, Some(target(false))),
        GateDecision::Deny(_)
    ));
    assert!(matches!(
        evaluate_gate(&enabled_config(), Some(&inner), Some(target(false))),
        GateDecision::Ask { .. }
    ));
}

#[test]
fn persistent_and_session_app_grants_bypass_ask() {
    let mut config = enabled_config();
    config.apps.insert(
        "COM.EXAMPLE.APP".into(),
        AppGrant {
            name: "Example".into(),
            decision: Access::Allow,
        },
    );
    let inner = SessionInner::default();
    assert_eq!(
        evaluate_gate(&config, Some(&inner), Some(target(false))),
        GateDecision::Allow
    );
    // Persistent deny wins over any session grant.
    let mut denied = enabled_config();
    denied.apps.insert(
        "com.example.App".into(),
        AppGrant {
            name: "Example".into(),
            decision: Access::Deny,
        },
    );
    let mut inner = SessionInner::default();
    inner.app_grants.insert("com.example.App".into());
    assert!(matches!(
        evaluate_gate(&denied, Some(&inner), Some(target(false))),
        GateDecision::Deny(_)
    ));
}

#[test]
fn system_input_needs_setting_then_session_grant() {
    let inner = SessionInner::default();
    assert!(matches!(
        evaluate_gate(&enabled_config(), Some(&inner), Some(target(true))),
        GateDecision::Deny(_)
    ));
    let mut config = enabled_config();
    config.allow_system_input = true;
    let mut inner = SessionInner::default();
    inner.app_grants.insert("com.example.App".into());
    assert!(matches!(
        evaluate_gate(&config, Some(&inner), Some(target(true))),
        GateDecision::Ask {
            system_input: true,
            ..
        }
    ));
    inner.system_input_granted = true;
    assert_eq!(
        evaluate_gate(&config, Some(&inner), Some(target(true))),
        GateDecision::Allow
    );
    assert_eq!(
        evaluate_gate(&enabled_config(), Some(&inner), Some(target(false))),
        GateDecision::Allow
    );
}

#[test]
fn execution_refuses_unapproved_targets() {
    let inner = SessionInner::default();
    assert!(execution_authorized(&enabled_config(), &inner, Some(target(false))).is_err());
    assert!(execution_authorized(&enabled_config(), &inner, None).is_ok());
    let mut config = enabled_config();
    config.allow_system_input = true;
    let mut inner = SessionInner::default();
    inner.app_grants.insert("com.example.App".into());
    assert!(execution_authorized(&config, &inner, Some(target(true))).is_err());
    inner.system_input_granted = true;
    assert!(execution_authorized(&config, &inner, Some(target(true))).is_ok());
}

#[test]
fn image_points_map_into_window_points() {
    let bounds = Rect {
        x: 100.0,
        y: 50.0,
        width: 1000.0,
        height: 500.0,
    };
    let image = ImageDims {
        width: 2000,
        height: 1000,
    };
    let (x, y) = map_image_point(image, bounds, 1000.0, 500.0).expect("center");
    assert_eq!((x, y), (600.0, 300.0));
    assert!(map_image_point(image, bounds, -1.0, 0.0)
        .unwrap_err()
        .starts_with("OUT_OF_BOUNDS"));
    assert!(map_image_point(image, bounds, 2000.0, 0.0).is_err());
    assert!(map_image_point(image, bounds, f64::NAN, 0.0).is_err());
}

#[test]
fn rect_tolerance_matches_geometry_contract() {
    let a = Rect {
        x: 1.0,
        y: 2.0,
        width: 100.0,
        height: 80.0,
    };
    let b = Rect {
        x: 1.4,
        y: 1.7,
        width: 100.6,
        height: 79.6,
    };
    assert!(rect_close(a, b, 1.0));
    assert!(!rect_close(a, Rect { width: 102.0, ..b }, 1.0));
}
