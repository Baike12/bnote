//! Process-directed or system-wide pointer and keyboard actions bound to a
//! snapshot frame.

use super::actions::{
    element_center, fail, map_image_point, parse_button, parse_modifiers, require_foreground,
    require_image, snapshot_base_required, text, validate_snapshot,
};
use super::mac;
use super::state::SessionState;
use crate::agent::tools::ToolOutput;
use serde_json::Value;
use std::time::Duration;

pub(super) fn action_click(state: &SessionState, input: &Value) -> ToolOutput {
    let base = match snapshot_base_required(state, input) {
        Ok(base) => base,
        Err(e) => return fail(e),
    };
    let current = match validate_snapshot(&base) {
        Ok(current) => current,
        Err(e) => return fail(e),
    };
    let use_system = input["use_system_input"].as_bool().unwrap_or(false);
    if let Err(e) = require_foreground(&base, &current, use_system) {
        return fail(e);
    }
    let button = match parse_button(input) {
        Ok(b) => b,
        Err(e) => return fail(e),
    };
    let count = input["click_count"].as_u64().unwrap_or(1) as u32;
    let modifiers = parse_modifiers(input);
    if let Err(e) = mac::input::parse_modifier_list(&modifiers) {
        return fail(e);
    }
    let element_id = input["element_id"].as_u64().map(|n| n as u32);
    let coords = match (input["x"].as_f64(), input["y"].as_f64()) {
        (Some(x), Some(y)) => Some((x, y)),
        (None, None) => None,
        _ => return fail("INVALID_ARGUMENT: x and y must be provided together".into()),
    };
    if element_id.is_some() && coords.is_some() {
        return fail("INVALID_ARGUMENT: provide either element_id or x/y, not both".into());
    }
    if let Some(element_id) = element_id {
        let Some(node) = state.snapshot_node(&base.id, element_id) else {
            return fail(format!(
                "SNAPSHOT_STALE: element [e{element_id}] is not in snapshot {}",
                base.id
            ));
        };
        if button == mac::input::Button::Left
            && count == 1
            && modifiers.is_empty()
            && !use_system
            && node.has_action("AXPress")
        {
            match node.element.press() {
                Ok(()) => {
                    return text(format!(
                        "Clicked [e{element_id}] {} \"{}\" via accessibility AXPress; snapshot again to verify the result",
                        node.role,
                        node.title.clone().unwrap_or_default()
                    ))
                }
                Err(e) => {
                    if node.bounds.is_none() {
                        return fail(format!("ACTION_FAILED: AXPress failed and the element has no bounds: {e}"));
                    }
                }
            }
        }
        let (gx, gy) = match element_center(&node, &base) {
            Ok(p) => p,
            Err(e) => return fail(e),
        };
        match mac::input::click(base.app.pid, (gx, gy), button, count, &modifiers, use_system) {
            Ok(()) => text(format!(
                "{}Clicked [e{element_id}] {} \"{}\" @screen({gx:.0},{gy:.0}){}; snapshot again to verify",
                if use_system { "[system input] " } else { "" },
                node.role,
                node.title.clone().unwrap_or_default(),
                if count > 1 { format!(" x{count}") } else { String::new() }
            )),
            Err(e) => fail(e),
        }
    } else if let Some((x, y)) = coords {
        let image = match require_image(&base) {
            Ok(image) => image,
            Err(e) => return fail(e),
        };
        let (gx, gy) = match map_image_point(image, base.bounds, x, y) {
            Ok(p) => p,
            Err(e) => return fail(e),
        };
        match mac::input::click(base.app.pid, (gx, gy), button, count, &modifiers, use_system) {
            Ok(()) => text(format!(
                "{}Clicked screenshot pixel ({x:.0},{y:.0}) -> screen({gx:.0},{gy:.0}) click_count={count}; snapshot again to verify",
                if use_system { "[system input] " } else { "" }
            )),
            Err(e) => fail(e),
        }
    } else {
        fail("INVALID_ARGUMENT: click requires element_id or x/y".into())
    }
}

pub(super) fn action_type(state: &SessionState, input: &Value) -> ToolOutput {
    let base = match snapshot_base_required(state, input) {
        Ok(base) => base,
        Err(e) => return fail(e),
    };
    let current = match validate_snapshot(&base) {
        Ok(current) => current,
        Err(e) => return fail(e),
    };
    let use_system = input["use_system_input"].as_bool().unwrap_or(false);
    if let Err(e) = require_foreground(&base, &current, use_system) {
        return fail(e);
    }
    let Some(text_value) = input["text"].as_str() else {
        return fail("INVALID_ARGUMENT: type requires a text string".into());
    };
    if text_value.is_empty() {
        return fail("INVALID_ARGUMENT: text must not be empty".into());
    }
    let clear = input["clear"].as_bool().unwrap_or(false);
    let element_id = input["element_id"].as_u64().map(|n| n as u32);
    if let Some(element_id) = element_id {
        let Some(node) = state.snapshot_node(&base.id, element_id) else {
            return fail(format!(
                "SNAPSHOT_STALE: element [e{element_id}] is not in snapshot {}",
                base.id
            ));
        };
        let current_empty = node
            .value
            .as_deref()
            .map(|v| v.trim().is_empty())
            .unwrap_or(true);
        if node.value_settable && (clear || current_empty) {
            return match node.element.set_value(text_value) {
                Ok(()) => text(format!(
                    "Set text of [e{element_id}] via accessibility AXValue ({} chars); snapshot again to verify",
                    text_value.chars().count()
                )),
                Err(e) => fail(format!("ACTION_FAILED: cannot set the value of [e{element_id}]: {e}")),
            };
        }
        // Focus the element before physical typing; AXFocused first, then a
        // background click at its center as fallback.
        let focused = node.element.set_focused().is_ok();
        if !focused {
            let (gx, gy) = match element_center(&node, &base) {
                Ok(p) => p,
                Err(e) => return fail(e),
            };
            if let Err(e) = mac::input::click(
                base.app.pid,
                (gx, gy),
                mac::input::Button::Left,
                1,
                &[],
                use_system,
            ) {
                return fail(e);
            }
            std::thread::sleep(Duration::from_millis(60));
        }
        if clear {
            let select_all = match mac::input::parse_chord("cmd+a") {
                Ok(chord) => chord,
                Err(e) => return fail(e),
            };
            if let Err(e) = mac::input::press_keys(base.app.pid, &select_all, use_system) {
                return fail(e);
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        match mac::input::type_text(base.app.pid, text_value, use_system) {
            Ok(()) => text(format!(
                "{}Typed {} chars into [e{element_id}]{}; snapshot again to verify",
                if use_system { "[system input] " } else { "" },
                text_value.chars().count(),
                if clear {
                    " (cleared using the keyboard)"
                } else {
                    ""
                }
            )),
            Err(e) => fail(e),
        }
    } else {
        match mac::input::type_text(base.app.pid, text_value, use_system) {
            Ok(()) => text(format!(
                "{}Typed {} chars into the focused element; snapshot again to verify",
                if use_system { "[system input] " } else { "" },
                text_value.chars().count()
            )),
            Err(e) => fail(e),
        }
    }
}

pub(super) fn action_key(state: &SessionState, input: &Value) -> ToolOutput {
    let base = match snapshot_base_required(state, input) {
        Ok(base) => base,
        Err(e) => return fail(e),
    };
    let current = match validate_snapshot(&base) {
        Ok(current) => current,
        Err(e) => return fail(e),
    };
    let use_system = input["use_system_input"].as_bool().unwrap_or(false);
    if let Err(e) = require_foreground(&base, &current, use_system) {
        return fail(e);
    }
    let Some(keys) = input["keys"].as_str() else {
        return fail("INVALID_ARGUMENT: key requires keys (example: cmd+c)".into());
    };
    let chord = match mac::input::parse_chord(keys) {
        Ok(chord) => chord,
        Err(e) => return fail(e),
    };
    match mac::input::press_keys(base.app.pid, &chord, use_system) {
        Ok(()) => text(format!(
            "{}Sent keys {keys}; snapshot again to verify",
            if use_system { "[system input] " } else { "" }
        )),
        Err(e) => fail(e),
    }
}

pub(super) fn action_scroll(state: &SessionState, input: &Value) -> ToolOutput {
    let base = match snapshot_base_required(state, input) {
        Ok(base) => base,
        Err(e) => return fail(e),
    };
    let current = match validate_snapshot(&base) {
        Ok(current) => current,
        Err(e) => return fail(e),
    };
    let use_system = input["use_system_input"].as_bool().unwrap_or(false);
    if let Err(e) = require_foreground(&base, &current, use_system) {
        return fail(e);
    }
    let direction = input["direction"]
        .as_str()
        .unwrap_or("down")
        .trim()
        .to_lowercase();
    let amount = input["amount"].as_u64().unwrap_or(3) as i32;
    if !(1..=10).contains(&amount) {
        return fail("INVALID_ARGUMENT: amount must be within 1..10 lines".into());
    }
    let (dx, dy) = match direction.as_str() {
        "up" => (0, amount),
        "down" => (0, -amount),
        "left" => (amount, 0),
        "right" => (-amount, 0),
        other => {
            return fail(format!(
                "INVALID_ARGUMENT: unknown scroll direction \"{other}\" (up/down/left/right)"
            ))
        }
    };
    let element_id = input["element_id"].as_u64().map(|n| n as u32);
    let mut anchor: Option<(f64, f64)> = None;
    if let Some(element_id) = element_id {
        let Some(node) = state.snapshot_node(&base.id, element_id) else {
            return fail(format!(
                "SNAPSHOT_STALE: element [e{element_id}] is not in snapshot {}",
                base.id
            ));
        };
        match element_center(&node, &base) {
            Ok(point) => anchor = Some(point),
            Err(e) => return fail(e),
        }
    } else if let (Some(x), Some(y)) = (input["x"].as_f64(), input["y"].as_f64()) {
        let image = match require_image(&base) {
            Ok(image) => image,
            Err(e) => return fail(e),
        };
        match map_image_point(image, base.bounds, x, y) {
            Ok(point) => anchor = Some(point),
            Err(e) => return fail(e),
        }
    }
    let point = anchor.unwrap_or_else(|| base.bounds.center());
    match mac::input::scroll(base.app.pid, point, dx, dy, use_system) {
        Ok(()) => text(format!(
            "{}Scrolled {direction} {amount} lines at screen({:.0},{:.0}); snapshot again to verify",
            if use_system { "[system input] " } else { "" },
            point.0,
            point.1
        )),
        Err(e) => fail(e),
    }
}

pub(super) fn action_drag(state: &SessionState, input: &Value) -> ToolOutput {
    let base = match snapshot_base_required(state, input) {
        Ok(base) => base,
        Err(e) => return fail(e),
    };
    let current = match validate_snapshot(&base) {
        Ok(current) => current,
        Err(e) => return fail(e),
    };
    let use_system = input["use_system_input"].as_bool().unwrap_or(false);
    if let Err(e) = require_foreground(&base, &current, use_system) {
        return fail(e);
    }
    let image = match require_image(&base) {
        Ok(image) => image,
        Err(e) => return fail(e),
    };
    let (Some(from_x), Some(from_y), Some(to_x), Some(to_y)) = (
        input["from_x"].as_f64(),
        input["from_y"].as_f64(),
        input["to_x"].as_f64(),
        input["to_y"].as_f64(),
    ) else {
        return fail(
            "INVALID_ARGUMENT: drag requires from_x/from_y/to_x/to_y (screenshot pixels)".into(),
        );
    };
    let from = match map_image_point(image, base.bounds, from_x, from_y) {
        Ok(p) => p,
        Err(e) => return fail(e),
    };
    let to = match map_image_point(image, base.bounds, to_x, to_y) {
        Ok(p) => p,
        Err(e) => return fail(e),
    };
    let duration_ms = input["duration_ms"].as_u64().unwrap_or(300);
    match mac::input::drag(base.app.pid, from, to, duration_ms, use_system) {
        Ok(()) => text(format!(
            "{}Dragged ({from_x:.0},{from_y:.0}) -> ({to_x:.0},{to_y:.0}); snapshot again to verify",
            if use_system { "[system input] " } else { "" }
        )),
        Err(e) => fail(e),
    }
}
