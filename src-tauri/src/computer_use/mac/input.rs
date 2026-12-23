//! Pointer and keyboard synthesis. Process-directed events are the default
//! (they do not move the user's pointer); system-wide events are only posted
//! after the caller has checked the system-input grant and foreground target.

use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{
    CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGKeyCode, CGMouseButton,
    CGScrollEventUnit,
};
use std::thread::sleep;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chord {
    pub key_code: CGKeyCode,
    pub key_flags: CGEventFlags,
    pub modifiers: Vec<(CGKeyCode, CGEventFlags)>,
}

fn event_point(x: f64, y: f64) -> Result<CGPoint, String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("INVALID_ARGUMENT: coordinates must be finite numbers".into());
    }
    Ok(CGPoint { x, y })
}

pub fn parse_modifier(name: &str) -> Option<(CGKeyCode, CGEventFlags)> {
    match name.trim().to_lowercase().as_str() {
        "cmd" | "command" | "meta" | "⌘" => Some((55, CGEventFlags::MaskCommand)),
        "shift" | "⇧" => Some((56, CGEventFlags::MaskShift)),
        "alt" | "option" | "opt" | "⌥" => Some((58, CGEventFlags::MaskAlternate)),
        "ctrl" | "control" | "⌃" => Some((59, CGEventFlags::MaskControl)),
        "fn" => Some((63, CGEventFlags::MaskSecondaryFn)),
        _ => None,
    }
}

pub fn parse_modifier_list(list: &[String]) -> Result<CGEventFlags, String> {
    let mut flags = CGEventFlags(0);
    for name in list {
        let (_, flag) = parse_modifier(name)
            .ok_or_else(|| format!("INVALID_ARGUMENT: unknown modifier \"{name}\""))?;
        flags |= flag;
    }
    Ok(flags)
}

fn key_code(name: &str) -> Option<CGKeyCode> {
    let key = name.trim().to_lowercase();
    let code = match key.as_str() {
        "a" => 0,
        "s" => 1,
        "d" => 2,
        "f" => 3,
        "h" => 4,
        "g" => 5,
        "z" => 6,
        "x" => 7,
        "c" => 8,
        "v" => 9,
        "b" => 11,
        "q" => 12,
        "w" => 13,
        "e" => 14,
        "r" => 15,
        "y" => 16,
        "t" => 17,
        "1" => 18,
        "2" => 19,
        "3" => 20,
        "4" => 21,
        "6" => 22,
        "5" => 23,
        "=" => 24,
        "9" => 25,
        "7" => 26,
        "-" => 27,
        "8" => 28,
        "0" => 29,
        "]" => 30,
        "o" => 31,
        "u" => 32,
        "[" => 33,
        "i" => 34,
        "p" => 35,
        "return" | "enter" => 36,
        "l" => 37,
        "j" => 38,
        "'" => 39,
        "k" => 40,
        ";" => 41,
        "\\" => 42,
        "," => 43,
        "/" => 44,
        "n" => 45,
        "m" => 46,
        "." => 47,
        "tab" => 48,
        "space" => 49,
        "`" => 50,
        "delete" | "backspace" => 51,
        "escape" | "esc" => 53,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        "home" => 115,
        "pageup" | "page_up" => 116,
        "forwarddelete" | "forward_delete" | "del" => 117,
        "end" => 119,
        "pagedown" | "page_down" => 121,
        "left" | "arrowleft" => 123,
        "right" | "arrowright" => 124,
        "down" | "arrowdown" => 125,
        "up" | "arrowup" => 126,
        _ => return None,
    };
    Some(code)
}

pub fn parse_chord(input: &str) -> Result<Chord, String> {
    let raw = input.trim().to_lowercase();
    if raw.is_empty() {
        return Err("INVALID_ARGUMENT: keys must not be empty (example: cmd+c)".into());
    }
    let is_plus = raw == "+" || raw.ends_with("++");
    let mut parts: Vec<&str> = raw
        .split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty() && *part != "plus")
        .collect();
    if is_plus {
        parts.push("plus");
    }
    if parts.is_empty() {
        return Err("INVALID_ARGUMENT: keys has no non-modifier key (example: cmd+c)".into());
    }
    let key_name = *parts.last().unwrap_or(&"");
    if parts.len() == 1 && parse_modifier(key_name).is_some() {
        return Err(format!(
            "INVALID_ARGUMENT: \"{input}\" contains only modifiers; example: cmd+c"
        ));
    }
    let mut modifiers = Vec::new();
    let mut flags = CGEventFlags(0);
    for name in &parts[..parts.len() - 1] {
        let (code, flag) = parse_modifier(name).ok_or_else(|| {
            format!(
                "INVALID_ARGUMENT: unknown modifier \"{name}\" (supported: cmd/ctrl/alt/shift/fn)"
            )
        })?;
        if !modifiers
            .iter()
            .any(|(existing, _): &(u16, CGEventFlags)| *existing == code)
        {
            flags |= flag;
            modifiers.push((code, flag));
        }
    }
    let (key_code, extra_flags) = if key_name == "plus" {
        (24, CGEventFlags::MaskShift)
    } else {
        (
            key_code(key_name)
                .ok_or_else(|| format!("INVALID_ARGUMENT: unsupported key \"{key_name}\""))?,
            CGEventFlags(0),
        )
    };
    Ok(Chord {
        key_code,
        key_flags: flags | extra_flags,
        modifiers,
    })
}

fn post(event: &CGEvent, pid: i32, use_system_input: bool) {
    if use_system_input {
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
    } else {
        CGEvent::post_to_pid(pid, Some(event));
    }
}

fn mouse_event(
    kind: CGEventType,
    button: CGMouseButton,
    point: CGPoint,
    flags: CGEventFlags,
) -> Result<objc2_core_foundation::CFRetained<CGEvent>, String> {
    let event = CGEvent::new_mouse_event(None, kind, point, button)
        .ok_or_else(|| "INPUT_FAILED: cannot create mouse event".to_string())?;
    CGEvent::set_flags(Some(&event), flags);
    Ok(event)
}

fn key_event(
    code: CGKeyCode,
    down: bool,
    flags: CGEventFlags,
) -> Result<objc2_core_foundation::CFRetained<CGEvent>, String> {
    let event = CGEvent::new_keyboard_event(None, code, down)
        .ok_or_else(|| "INPUT_FAILED: cannot create keyboard event".to_string())?;
    CGEvent::set_flags(Some(&event), flags);
    Ok(event)
}

fn button_types(button: Button, dragged: bool) -> (CGEventType, CGEventType, CGMouseButton) {
    match button {
        Button::Left => (
            if dragged {
                CGEventType::LeftMouseDragged
            } else {
                CGEventType::LeftMouseDown
            },
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
        ),
        Button::Right => (
            if dragged {
                CGEventType::RightMouseDragged
            } else {
                CGEventType::RightMouseDown
            },
            CGEventType::RightMouseUp,
            CGMouseButton::Right,
        ),
        Button::Middle => (
            if dragged {
                CGEventType::OtherMouseDragged
            } else {
                CGEventType::OtherMouseDown
            },
            CGEventType::OtherMouseUp,
            CGMouseButton::Center,
        ),
    }
}

pub fn click(
    pid: i32,
    point: (f64, f64),
    button: Button,
    count: u32,
    modifiers: &[String],
    use_system_input: bool,
) -> Result<(), String> {
    let point = event_point(point.0, point.1)?;
    if !(1..=3).contains(&count) || (button != Button::Left && count != 1) {
        return Err(
            "INVALID_ARGUMENT: click_count supports 1..3 and only the left button can multi-click"
                .into(),
        );
    }
    let flags = parse_modifier_list(modifiers)?;
    let (down_type, up_type, native_button) = button_types(button, false);
    let move_event = mouse_event(CGEventType::MouseMoved, CGMouseButton::Left, point, flags)?;
    let mut pairs = Vec::new();
    for index in 1..=count {
        let down = mouse_event(down_type, native_button, point, flags)?;
        CGEvent::set_integer_value_field(
            Some(&down),
            objc2_core_graphics::CGEventField::MouseEventClickState,
            i64::from(index),
        );
        let up = mouse_event(up_type, native_button, point, flags)?;
        CGEvent::set_integer_value_field(
            Some(&up),
            objc2_core_graphics::CGEventField::MouseEventClickState,
            i64::from(index),
        );
        pairs.push((down, up));
    }
    post(&move_event, pid, use_system_input);
    sleep(Duration::from_millis(15));
    for (index, (down, up)) in pairs.iter().enumerate() {
        post(down, pid, use_system_input);
        sleep(Duration::from_millis(if button == Button::Left {
            12
        } else {
            28
        }));
        post(up, pid, use_system_input);
        if index + 1 < pairs.len() {
            sleep(Duration::from_millis(80));
        }
    }
    Ok(())
}

pub fn drag(
    pid: i32,
    from: (f64, f64),
    to: (f64, f64),
    duration_ms: u64,
    use_system_input: bool,
) -> Result<(), String> {
    let start = event_point(from.0, from.1)?;
    let end = event_point(to.0, to.1)?;
    let (down_type, up_type, native_button) = button_types(Button::Left, false);
    let (drag_type, _, _) = button_types(Button::Left, true);
    let duration_ms = duration_ms.clamp(50, 2000);
    let steps = 12u64;
    let move_event = mouse_event(
        CGEventType::MouseMoved,
        CGMouseButton::Left,
        start,
        CGEventFlags(0),
    )?;
    let down = mouse_event(down_type, native_button, start, CGEventFlags(0))?;
    let mut dragged = Vec::with_capacity(steps as usize);
    for step in 1..=steps {
        let t = step as f64 / steps as f64;
        let point = CGPoint {
            x: start.x + (end.x - start.x) * t,
            y: start.y + (end.y - start.y) * t,
        };
        dragged.push(mouse_event(
            drag_type,
            native_button,
            point,
            CGEventFlags(0),
        )?);
    }
    let up = mouse_event(up_type, native_button, end, CGEventFlags(0))?;
    post(&move_event, pid, use_system_input);
    sleep(Duration::from_millis(15));
    post(&down, pid, use_system_input);
    let step_sleep = Duration::from_millis((duration_ms / steps).max(1));
    for event in &dragged {
        sleep(step_sleep);
        post(event, pid, use_system_input);
    }
    sleep(Duration::from_millis(20));
    post(&up, pid, use_system_input);
    Ok(())
}

pub fn scroll(
    pid: i32,
    point: (f64, f64),
    delta_lines_x: i32,
    delta_lines_y: i32,
    use_system_input: bool,
) -> Result<(), String> {
    if delta_lines_x == 0 && delta_lines_y == 0 {
        return Err("INVALID_ARGUMENT: scroll delta must not be zero".into());
    }
    if !(-10..=10).contains(&delta_lines_x) || !(-10..=10).contains(&delta_lines_y) {
        return Err("INVALID_ARGUMENT: scroll delta must be within -10..10 lines".into());
    }
    let point = event_point(point.0, point.1)?;
    let event = CGEvent::new_scroll_wheel_event2(
        None,
        CGScrollEventUnit::Line,
        2,
        delta_lines_y,
        delta_lines_x,
        0,
    )
    .ok_or_else(|| "INPUT_FAILED: cannot create scroll event".to_string())?;
    CGEvent::set_location(Some(&event), point);
    CGEvent::set_flags(Some(&event), CGEventFlags(0));
    post(&event, pid, use_system_input);
    Ok(())
}

pub fn press_keys(pid: i32, chord: &Chord, use_system_input: bool) -> Result<(), String> {
    let mut events: Vec<(objc2_core_foundation::CFRetained<CGEvent>, bool)> = Vec::new();
    let mut flags = CGEventFlags(0);
    // Prepare every event before posting any so a creation failure cannot
    // leave modifiers held down.
    for (code, flag) in &chord.modifiers {
        flags |= *flag;
        events.push((key_event(*code, true, flags)?, true));
    }
    let key_flags = flags | chord.key_flags;
    events.push((key_event(chord.key_code, true, key_flags)?, true));
    events.push((key_event(chord.key_code, false, key_flags)?, false));
    for (index, (code, flag)) in chord.modifiers.iter().enumerate().rev() {
        let mut release_flags = flags;
        // Remove this and any later modifiers from the release flags.
        for (_, later) in chord.modifiers.iter().skip(index) {
            release_flags = CGEventFlags(release_flags.0 & !later.0);
        }
        let _ = flag;
        events.push((key_event(*code, false, release_flags)?, false));
    }
    for (event, _) in &events {
        post(event, pid, use_system_input);
        sleep(Duration::from_millis(8));
    }
    Ok(())
}

pub fn type_text(pid: i32, text: &str, use_system_input: bool) -> Result<(), String> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    if normalized.is_empty() {
        return Err("INVALID_ARGUMENT: text must not be empty".into());
    }
    for ch in normalized.chars() {
        match ch {
            '\n' => send_key_tap(pid, 36, use_system_input)?,
            '\t' => send_key_tap(pid, 48, use_system_input)?,
            _ => {
                let mut buffer = [0u16; 2];
                let units = ch.encode_utf16(&mut buffer);
                let down = CGEvent::new_keyboard_event(None, 0, true)
                    .ok_or_else(|| "INPUT_FAILED: cannot create text event".to_string())?;
                let up = CGEvent::new_keyboard_event(None, 0, false)
                    .ok_or_else(|| "INPUT_FAILED: cannot create text event".to_string())?;
                CGEvent::set_flags(Some(&down), CGEventFlags(0));
                CGEvent::set_flags(Some(&up), CGEventFlags(0));
                unsafe {
                    CGEvent::keyboard_set_unicode_string(
                        Some(&down),
                        units.len() as u64,
                        units.as_ptr(),
                    );
                    CGEvent::keyboard_set_unicode_string(
                        Some(&up),
                        units.len() as u64,
                        units.as_ptr(),
                    );
                }
                post(&down, pid, use_system_input);
                sleep(Duration::from_millis(4));
                post(&up, pid, use_system_input);
                sleep(Duration::from_millis(4));
            }
        }
    }
    Ok(())
}

fn send_key_tap(pid: i32, code: CGKeyCode, use_system_input: bool) -> Result<(), String> {
    let down = key_event(code, true, CGEventFlags(0))?;
    let up = key_event(code, false, CGEventFlags(0))?;
    post(&down, pid, use_system_input);
    sleep(Duration::from_millis(8));
    post(&up, pid, use_system_input);
    sleep(Duration::from_millis(8));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chord_parses_modifiers_and_key() {
        let chord = parse_chord("cmd+shift+t").expect("chord");
        assert_eq!(chord.key_code, 17);
        assert_eq!(chord.modifiers.len(), 2);
        assert!(chord.key_flags.contains(CGEventFlags::MaskCommand));
        assert!(chord.key_flags.contains(CGEventFlags::MaskShift));
    }

    #[test]
    fn chord_rejects_modifier_only_and_unknown_keys() {
        assert!(parse_chord("cmd").is_err());
        assert!(parse_chord("cmd+unknownkey").is_err());
        assert!(parse_chord("").is_err());
    }

    #[test]
    fn plus_and_special_keys_map() {
        let plus = parse_chord("cmd++").expect("plus chord");
        assert_eq!(plus.key_code, 24);
        assert!(plus.key_flags.contains(CGEventFlags::MaskShift));
        assert_eq!(parse_chord("return").expect("return").key_code, 36);
        assert_eq!(parse_chord("esc").expect("esc").key_code, 53);
    }

    #[test]
    fn modifier_list_parses_aliases() {
        let flags =
            parse_modifier_list(&["cmd".into(), "option".into(), "ctrl".into()]).expect("flags");
        assert!(flags.contains(CGEventFlags::MaskCommand));
        assert!(flags.contains(CGEventFlags::MaskAlternate));
        assert!(flags.contains(CGEventFlags::MaskControl));
        assert!(parse_modifier_list(&["super".into()]).is_err());
    }
}
