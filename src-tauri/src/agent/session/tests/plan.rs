//! Plan mode's exit rules.

use super::*;

/// A session created while the settings default to plan has no previous mode.
/// Leaving plan mode must not return to plan: the tool would announce
/// "implement it now" while every write stays denied.
#[tokio::test]
async fn leaving_plan_mode_with_a_plan_default_returns_to_auto() {
    use crate::agent::permissions::Mode;
    let session = dispatch_session("s-exit-plan");
    let plans = std::env::temp_dir().join(format!("bnote-plans-{}", std::process::id()));
    std::fs::create_dir_all(&plans).expect("plans dir");
    {
        let mut settings = (*session.current_settings()).clone();
        settings.permissions.default_mode = Some("plan".into());
        settings.plans_directory = Some(plans.to_string_lossy().to_string());
        *session.settings.lock().expect("settings") = std::sync::Arc::new(settings);
    }
    session.set_permission_mode(Mode::Plan);
    let plan = serde_json::json!({"plan": "# The plan\n\n1. do the thing"});
    let exit = session.exit_plan_mode(&plan);
    let approve = async {
        loop {
            let id = session
                .pending_permissions
                .lock()
                .expect("map")
                .keys()
                .next()
                .cloned();
            if let Some(id) = id {
                session
                    .resolve_permission(
                        &id,
                        PermissionAnswer {
                            allow: true,
                            feedback: None,
                            remember: false,
                        },
                    )
                    .expect("resolve");
                return;
            }
            tokio::task::yield_now().await;
        }
    };
    let (out, ()) = tokio::join!(exit, approve);
    assert!(out.ok, "{}", out.text);
    assert_eq!(session.permission_mode(), Mode::Auto);
}
