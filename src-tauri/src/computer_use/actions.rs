//! Observe/control actions for the `Computer` tool: discovery, snapshot,
//! activate, launch, and the dispatcher.

use super::config::{load_config, AppIdentity};
use super::mac;
use super::state::{
    execution_authorized, resolve_target_inner, ImageDims, SessionState, SnapshotBase,
};
use super::{Rect, DEFAULT_MAX_ELEMENTS, MAX_MAX_ELEMENTS, SNAPSHOT_TTL};
use crate::agent::tools::{ToolContext, ToolOutput};
use crate::agent::types::InlineImage;
use base64::Engine as _;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

pub(super) fn map_image_point(
    image: ImageDims,
    bounds: Rect,
    x: f64,
    y: f64,
) -> Result<(f64, f64), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("INVALID_ARGUMENT: coordinates must be finite numbers".into());
    }
    if image.width == 0 || image.height == 0 {
        return Err("SNAPSHOT_NO_IMAGE: snapshot has no image dimensions".into());
    }
    if x < 0.0 || y < 0.0 || x >= f64::from(image.width) || y >= f64::from(image.height) {
        return Err(format!(
            "OUT_OF_BOUNDS: coordinate ({x},{y}) is outside the screenshot range 0..{} x 0..{}",
            image.width, image.height
        ));
    }
    let gx = bounds.x + (x / f64::from(image.width)) * bounds.width;
    let gy = bounds.y + (y / f64::from(image.height)) * bounds.height;
    Ok((gx, gy))
}

pub(super) fn rect_close(a: Rect, b: Rect, tolerance: f64) -> bool {
    (a.x - b.x).abs() <= tolerance
        && (a.y - b.y).abs() <= tolerance
        && (a.width - b.width).abs() <= tolerance
        && (a.height - b.height).abs() <= tolerance
}

pub(super) fn require_image(base: &SnapshotBase) -> Result<ImageDims, String> {
    base.image.ok_or_else(|| {
        "SNAPSHOT_NO_IMAGE: this snapshot has no screenshot, so coordinate actions are unavailable. Take a new snapshot with include_screenshot=true on a vision model, or use element_id.".into()
    })
}

pub(super) fn validate_snapshot(base: &SnapshotBase) -> Result<mac::apps::WindowInfo, String> {
    if base.captured_at.elapsed() > SNAPSHOT_TTL {
        return Err("SNAPSHOT_STALE: snapshot is older than 5 minutes; take a new snapshot".into());
    }
    let current = mac::apps::window_info(base.app.pid, base.window_id)
        .ok_or_else(|| "SNAPSHOT_STALE: target window closed or no longer exists; call list_windows/snapshot again".to_string())?;
    if !rect_close(current.bounds, base.bounds, 1.0) {
        return Err(
            "SNAPSHOT_STALE: window moved or resized after the snapshot; snapshot again before acting".into(),
        );
    }
    Ok(current)
}

pub(super) fn require_foreground(
    base: &SnapshotBase,
    current: &mac::apps::WindowInfo,
    use_system_input: bool,
) -> Result<(), String> {
    if !use_system_input {
        return Ok(());
    }
    if !current.onscreen {
        return Err("FOREGROUND_REQUIRED: target window is not on screen; activate and snapshot again before system input".into());
    }
    match mac::apps::frontmost_pid() {
        Some(pid) if pid == base.app.pid => Ok(()),
        Some(pid) => Err(format!(
            "FOREGROUND_REQUIRED: system input requires the target app in front (frontmost pid={pid}, target pid={}). Activate and snapshot again, or use process-directed input.",
            base.app.pid
        )),
        None => Err("FOREGROUND_REQUIRED: cannot determine the frontmost app; system input refused".into()),
    }
}

pub(super) fn element_center(
    node: &mac::ax::AxNode,
    base: &SnapshotBase,
) -> Result<(f64, f64), String> {
    let b = node.bounds.ok_or_else(|| {
        "INVALID_ARGUMENT: element has no usable bounds for coordinate click; snapshot again or use coordinates".to_string()
    })?;
    let (cx, cy) = b.center();
    let inside = cx >= base.bounds.x
        && cx <= base.bounds.x + base.bounds.width
        && cy >= base.bounds.y
        && cy <= base.bounds.y + base.bounds.height;
    if !inside || b.width <= 0.0 || b.height <= 0.0 {
        return Err(
            "INVALID_ARGUMENT: element bounds lie outside the snapshot window (covered or scrolled); snapshot again".into(),
        );
    }
    Ok((cx, cy))
}

pub(super) fn parse_button(input: &Value) -> Result<mac::input::Button, String> {
    match input["button"]
        .as_str()
        .unwrap_or("left")
        .trim()
        .to_lowercase()
        .as_str()
    {
        "left" => Ok(mac::input::Button::Left),
        "right" => Ok(mac::input::Button::Right),
        "middle" => Ok(mac::input::Button::Middle),
        other => Err(format!(
            "INVALID_ARGUMENT: unknown mouse button \"{other}\" (left/right/middle)"
        )),
    }
}

pub(super) fn parse_modifiers(input: &Value) -> Vec<String> {
    input["modifiers"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn snapshot_base_required(
    session: &SessionState,
    input: &Value,
) -> Result<SnapshotBase, String> {
    let id = input["snapshot_id"].as_str().ok_or_else(|| {
        "INVALID_ARGUMENT: missing snapshot_id (call action=snapshot first)".to_string()
    })?;
    session.snapshot_base(id).ok_or_else(|| {
        format!("SNAPSHOT_NOT_FOUND: snapshot {id} does not exist or expired; snapshot again")
    })
}

pub(super) fn text(value: String) -> ToolOutput {
    ToolOutput::text(true, value)
}

pub(super) fn fail(message: String) -> ToolOutput {
    ToolOutput::text(false, message)
}

fn action_list_apps() -> ToolOutput {
    let apps = mac::apps::list_running_apps();
    if apps.is_empty() {
        return fail("APP_LIST_EMPTY: no running applications to list".into());
    }
    let mut out = String::from("Running applications (bundle_id | name | pid | active):\n");
    for app in apps {
        out.push_str(&format!(
            "- {} | {} | {} | {}\n",
            app.bundle_id,
            app.name,
            app.pid,
            if app.active { "yes" } else { "no" }
        ));
    }
    text(out)
}

fn action_list_windows(input: &Value) -> ToolOutput {
    let Some(spec) = input["app"].as_str() else {
        return fail("INVALID_ARGUMENT: list_windows requires app (bundle id or app name)".into());
    };
    let app = match mac::apps::resolve_app(spec) {
        Ok(app) => app,
        Err(e) => return fail(e),
    };
    let windows = mac::apps::windows_for_pid(app.pid);
    if windows.is_empty() {
        return text(format!(
            "{} ({}) has no normal windows (pid {}); use launch or activate and retry.",
            app.name, app.bundle_id, app.pid
        ));
    }
    let mut out = format!("Windows for {} ({}):\n", app.name, app.bundle_id);
    for w in windows {
        out.push_str(&format!(
            "- window_id={} \"{}\" @({:.0},{:.0} {:.0}x{:.0}) {}\n",
            w.window_id,
            w.title,
            w.bounds.x,
            w.bounds.y,
            w.bounds.width,
            w.bounds.height,
            if w.onscreen {
                "onscreen"
            } else {
                "offscreen/minimized"
            }
        ));
    }
    text(out)
}

fn action_snapshot(ctx_vision: bool, state: &SessionState, input: &Value) -> ToolOutput {
    let Some(spec) = input["app"].as_str() else {
        return fail("INVALID_ARGUMENT: snapshot requires app (bundle id or app name)".into());
    };
    let app = match mac::apps::resolve_app(spec) {
        Ok(app) => app,
        Err(e) => return fail(e),
    };
    let include_ax = input["include_ax"].as_bool().unwrap_or(true);
    let include_screenshot = input["include_screenshot"].as_bool().unwrap_or(true);
    if !include_ax && !include_screenshot {
        return fail(
            "INVALID_ARGUMENT: include_ax and include_screenshot cannot both be false".into(),
        );
    }
    let max_elements = input["max_elements"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_ELEMENTS)
        .clamp(1, MAX_MAX_ELEMENTS);
    let windows = mac::apps::windows_for_pid(app.pid);
    let requested_window = input["window_id"].as_u64().map(|n| n as u32);
    let window = match requested_window {
        Some(id) => match windows.iter().find(|w| w.window_id == id) {
            Some(w) => w.clone(),
            None => {
                return fail(format!(
                    "WINDOW_NOT_FOUND: window {id} does not belong to {} or is closed; use list_windows for valid window_id values",
                    app.name
                ))
            }
        },
        None => match windows.iter().find(|w| w.onscreen).or_else(|| windows.first()) {
            Some(w) => w.clone(),
            None => {
                return fail(format!(
                    "NO_WINDOW: {} has no normal window; activate or launch it and retry",
                    app.name
                ))
            }
        },
    };
    let identity = AppIdentity {
        bundle_id: app.bundle_id.clone(),
        name: app.name.clone(),
        pid: app.pid,
    };
    let mut warnings: Vec<String> = Vec::new();
    let mut nodes: HashMap<u32, mac::ax::AxNode> = HashMap::new();
    let mut ax_lines: Vec<String> = Vec::new();
    let mut ax_ok = false;
    if include_ax {
        match mac::ax::snapshot_tree(app.pid, window.window_id, max_elements) {
            Ok(tree) if tree.scoped_to_window => {
                ax_ok = true;
                for (index, node) in tree.nodes.into_iter().enumerate() {
                    nodes.insert(index as u32, node);
                }
                ax_lines = tree.lines;
                if tree.truncated {
                    warnings.push(format!(
                        "AX tree truncated at {max_elements} elements; raise max_elements if needed"
                    ));
                }
            }
            Ok(_) => warnings.push(
                "AX could not identify this window (floating panel or no accessibility window); use screenshot coordinates".into(),
            ),
            Err(e) => warnings.push(format!("AX unavailable: {e}")),
        }
    }
    let mut images = Vec::new();
    let mut image_dims: Option<ImageDims> = None;
    if include_screenshot {
        if !ctx_vision {
            warnings.push(
                "The current model does not accept images; no screenshot attached. AX only (coordinate actions unavailable; include_screenshot=false)"
                    .into(),
            );
        } else {
            match mac::capture::capture_window(app.pid, window.window_id, window.bounds) {
                Ok(captured) => {
                    match crate::agent::tools::read::fit_image(captured.png, "image/png") {
                        Ok((bytes, media_type, note)) => {
                            let (sent_w, sent_h) = image_dimensions(&bytes)
                                .unwrap_or((captured.width, captured.height));
                            let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
                            images.push(InlineImage {
                                media_type: media_type.to_string(),
                                data,
                            });
                            image_dims = Some(ImageDims {
                                width: sent_w,
                                height: sent_h,
                            });
                            if !note.is_empty() {
                                warnings.push(format!("Screenshot resized{note}"));
                            }
                        }
                        Err(e) => warnings.push(format!("Screenshot resize failed: {e}")),
                    }
                }
                Err(e) => warnings.push(format!("Screenshot failed: {e}")),
            }
        }
    }
    if !ax_ok && images.is_empty() {
        return fail(format!(
            "snapshot failed: neither an AX tree nor a screenshot is available. {}",
            warnings.join("；")
        ));
    }
    let node_count = nodes.len();
    let snapshot_id = state.insert_snapshot(
        identity.clone(),
        window.window_id,
        window.bounds,
        image_dims,
        nodes,
    );
    let mut out = String::new();
    out.push_str(&format!("snapshot_id: {snapshot_id}\n"));
    out.push_str(&format!(
        "app: {} ({}, pid {})\n",
        identity.name, identity.bundle_id, identity.pid
    ));
    out.push_str(&format!(
        "window: window_id={} \"{}\" bounds=({:.0},{:.0} {:.0}x{:.0} points) {}\n",
        window.window_id,
        window.title,
        window.bounds.x,
        window.bounds.y,
        window.bounds.width,
        window.bounds.height,
        if window.onscreen {
            "onscreen"
        } else {
            "offscreen"
        }
    ));
    if let Some(dims) = image_dims {
        out.push_str(&format!(
            "image: {}x{} px attached; coordinates use these screenshot pixels with origin at top-left\n",
            dims.width, dims.height
        ));
    }
    for warning in &warnings {
        out.push_str(&format!("note: {warning}\n"));
    }
    if ax_ok {
        out.push_str(&format!(
            "ax_tree ({} elements; use element_id for [eN], do not reuse old snapshots after new observations):\n",
            node_count
        ));
        for line in ax_lines {
            out.push_str(&line);
            out.push('\n');
        }
    }
    ToolOutput {
        ok: true,
        text: out,
        images,
        diff: Vec::new(),
        diff_stats: None,
    }
}

fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    reader.into_dimensions().ok()
}

fn action_activate(input: &Value) -> ToolOutput {
    let Some(spec) = input["app"].as_str() else {
        return fail("INVALID_ARGUMENT: activate requires app".into());
    };
    let app = match mac::apps::resolve_app(spec) {
        Ok(app) => app,
        Err(e) => return fail(e),
    };
    match mac::apps::activate_pid(app.pid) {
        Ok(message) => text(format!(
            "{message}; snapshot again to confirm the foreground state before acting"
        )),
        Err(e) => fail(e),
    }
}

fn action_launch(input: &Value) -> ToolOutput {
    let Some(bundle) = input["bundle_id"]
        .as_str()
        .or_else(|| input["app"].as_str())
    else {
        return fail(
            "INVALID_ARGUMENT: launch requires bundle_id (for example com.apple.TextEdit)".into(),
        );
    };
    match mac::apps::launch_bundle(bundle) {
        Ok(message) => text(message),
        Err(e) => fail(e),
    }
}

pub(super) fn execute_sync(
    state: Option<Arc<SessionState>>,
    ctx_vision: bool,
    input: &Value,
) -> ToolOutput {
    let action = input["action"].as_str().unwrap_or("").trim().to_lowercase();
    let config = match load_config() {
        Ok(config) => config,
        Err(error) => return fail(error),
    };
    let Some(session) = state else {
        return fail("PERMISSION_DENIED: subagents cannot use Computer Use.".into());
    };
    {
        let inner = session.lock();
        let target = resolve_target_inner(&inner, input);
        if let Err(e) = execution_authorized(&config, &inner, target) {
            return fail(e);
        }
    }
    match action.as_str() {
        "list_apps" => action_list_apps(),
        "list_windows" => action_list_windows(input),
        "snapshot" => action_snapshot(ctx_vision, &session, input),
        "activate" => action_activate(input),
        "launch" => action_launch(input),
        "click" => super::input_actions::action_click(&session, input),
        "type" => super::input_actions::action_type(&session, input),
        "key" => super::input_actions::action_key(&session, input),
        "scroll" => super::input_actions::action_scroll(&session, input),
        "drag" => super::input_actions::action_drag(&session, input),
        other => fail(format!(
            "INVALID_ARGUMENT: unknown action \"{other}\"; supported: list_apps/list_windows/snapshot/activate/launch/click/type/key/scroll/drag"
        )),
    }
}

/// Executes the `Computer` tool off the async runtime worker (native AX and
/// ScreenCaptureKit calls block up to their own timeouts).
pub async fn execute(ctx: &ToolContext, _name: &str, input: &Value) -> ToolOutput {
    let state = ctx.computer_use.clone();
    let vision = ctx.vision.load(std::sync::atomic::Ordering::Relaxed);
    let input = input.clone();
    match tokio::task::spawn_blocking(move || execute_sync(state, vision, &input)).await {
        Ok(output) => output,
        Err(e) => ToolOutput::text(false, format!("COMPUTER_TASK_FAILED: {e}")),
    }
}
