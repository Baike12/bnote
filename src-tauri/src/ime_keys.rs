//! Native key-event handling for two IME contracts.
//!
//! 1. **Key gate for a pending input-source transition.** The input-source
//!    switch is asynchronous: a mode change reaches the backend over IPC, the
//!    async runtime dispatches the AppKit context hand-off to the main thread,
//!    and the context property transition itself can block the UI thread for
//!    tens of milliseconds. A key the user presses in that window is still
//!    dispatched by AppKit against the *old* input method. While a latest intent
//!    is armed, plain key events for the app are therefore held at the event
//!    pump and replayed in order as soon as the main-thread hand-off confirms
//!    the WebView's input context took the target. Command chords pass straight
//!    through, and an intent that misses or fails releases its held keys so
//!    they can never stay stuck.
//!
//! 2. **Raw key capture for vim normal/visual mode and the skill picker.** The
//!    system keeps the writing source (Chinese) active across normal ↔ insert
//!    and across the picker, so entering insert or picking a skill performs no
//!    AppKit input-source transition — activating a CJK source costs 20–35 ms
//!    on this machine. In those states plain keys are consumed here before
//!    AppKit/IME dispatch and forwarded to the page as synthetic DOM keyboard
//!    events; the keyboard stays on one source and the page handles ASCII vim
//!    commands/search. The JS side acknowledges focus changes by turning
//!    capture off when an input/dialog owns the keys.
//!
//! The monitor only runs on the main thread: the armed generation, the capture
//! flag and the hand-off flush are all visible there, and the held events live
//! in a main-thread-local queue so the AppKit objects never cross threads.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSApplication, NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSWindow,
};
use serde::Serialize;
use tauri::Manager;

/// Upper bound on held events: a stuck key repeats, and a bounded queue means
/// a long hold cannot grow memory without limit. Past the cap events pass
/// through (the switch is already well past the user's typing rhythm).
const MAX_HELD_KEYS: usize = 64;

/// The armed intent generation plus one; 0 means no transition is pending.
static ARMED_GENERATION: AtomicU64 = AtomicU64::new(0);
/// True while raw capture owns plain keys (vim normal/visual or skill picker).
static RAW_CAPTURE: AtomicBool = AtomicBool::new(false);
/// True while held events are being replayed, so the monitor passes them
/// through instead of re-queueing its own output (and if `sendEvent` re-enters
/// event dispatch).
static REPLAYING: AtomicBool = AtomicBool::new(false);
/// The installed monitor token; kept alive for the process lifetime.
static MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

thread_local! {
    static HELD: RefCell<VecDeque<Retained<NSEvent>>> = const { RefCell::new(VecDeque::new()) };
}

/// The payload the page receives for a captured key. Field names match the
/// DOM `KeyboardEvent` shape so the JS adapter can pass them through directly.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeKeyPayload {
    key: String,
    shift_key: bool,
    ctrl_key: bool,
    alt_key: bool,
    meta_key: bool,
    repeat: bool,
}

/// What the monitor should do with an event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeyRoute {
    Pass,
    Hold,
    Forward,
}

/// Pure routing decision, covered by unit tests without AppKit.
///
/// Raw capture wins over the gate: a captured key is dispatched as a synthetic
/// DOM event, independent of which WebView input context is active, so a
/// background source transition must not turn it into held latency. Command
/// chords always pass through (menu equivalents and clipboard are not text
/// input), as do events from other windows and replayed output.
fn route_key(
    armed: bool,
    capturing: bool,
    replaying: bool,
    command: bool,
    has_window: bool,
    main_window: bool,
) -> KeyRoute {
    if replaying || command || !has_window {
        return KeyRoute::Pass;
    }
    if capturing {
        return if main_window {
            KeyRoute::Forward
        } else if armed {
            KeyRoute::Hold
        } else {
            KeyRoute::Pass
        };
    }
    if armed {
        KeyRoute::Hold
    } else {
        KeyRoute::Pass
    }
}

/// The system input-source shortcut (Ctrl+Space / Ctrl+Option+Space) stays
/// native even while capture is on: it is the user switching sources by hand,
/// not text input. Command is handled separately.
fn is_source_shortcut(flags: NSEventModifierFlags, key_code: u16) -> bool {
    flags.contains(NSEventModifierFlags::Control) && key_code == 49
}

/// The armed slot encodes the owning generation plus one (0 = disarmed). A
/// completed command may only release the queue it armed itself.
fn generation_matches(armed: u64, generation: u64) -> bool {
    armed == generation.wrapping_add(1)
}

/// Fixed DOM `key` names for the macOS virtual key codes that carry editing
/// semantics. Printable keys come from the event's characters instead.
fn special_key_name(key_code: u16) -> Option<&'static str> {
    match key_code {
        36 | 76 => Some("Enter"),
        48 => Some("Tab"),
        49 => Some(" "),
        51 => Some("Backspace"),
        53 => Some("Escape"),
        115 => Some("Home"),
        116 => Some("PageUp"),
        117 => Some("Delete"),
        119 => Some("End"),
        121 => Some("PageDown"),
        123 => Some("ArrowLeft"),
        124 => Some("ArrowRight"),
        125 => Some("ArrowDown"),
        126 => Some("ArrowUp"),
        _ => None,
    }
}

fn printable(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|ch| !ch.is_control())
}

/// Picks the DOM `key` value from the event strings. Control combinations
/// produce control characters in `characters`; their base letter lives in
/// `charactersIgnoringModifiers` (Ctrl-d → "d") so the page's vim engine sees
/// `<C-d>`, not a control byte.
fn key_from_strings(
    characters: Option<&str>,
    ignoring: Option<&str>,
    ctrl: bool,
    alt: bool,
) -> Option<String> {
    let preferred = if ctrl && !alt { ignoring } else { characters };
    if let Some(value) = preferred.filter(|value| printable(value)) {
        return Some(value.to_string());
    }
    ignoring
        .filter(|value| printable(value))
        .map(str::to_string)
}

fn is_main_window(app: &tauri::AppHandle, event_window: &NSWindow) -> bool {
    let Some(window) = crate::main_window(app) else {
        return false;
    };
    let Ok(main) = window.ns_window() else {
        return false;
    };
    !main.is_null() && (event_window as *const NSWindow as *const c_void == main)
}

fn payload_for_event(event: &NSEvent) -> Option<NativeKeyPayload> {
    let key = if let Some(name) = special_key_name(event.keyCode()) {
        name.to_string()
    } else {
        let characters = event.characters().map(|s| s.to_string());
        let ignoring = event.charactersIgnoringModifiers().map(|s| s.to_string());
        let flags = event.modifierFlags();
        key_from_strings(
            characters.as_deref(),
            ignoring.as_deref(),
            flags.contains(NSEventModifierFlags::Control),
            flags.contains(NSEventModifierFlags::Option),
        )?
    };
    let flags = event.modifierFlags();
    Some(NativeKeyPayload {
        key,
        shift_key: flags.contains(NSEventModifierFlags::Shift),
        ctrl_key: flags.contains(NSEventModifierFlags::Control),
        alt_key: flags.contains(NSEventModifierFlags::Option),
        meta_key: flags.contains(NSEventModifierFlags::Command),
        repeat: event.isARepeat(),
    })
}

fn forward_to_page(app: &tauri::AppHandle, event: &NSEvent) -> Option<()> {
    let payload = payload_for_event(event)?;
    let json = match serde_json::to_string(&payload) {
        Ok(json) => json,
        Err(error) => {
            eprintln!("[bnote] native key payload serialization failed: {error}");
            return None;
        }
    };
    let webview = app.get_webview("main")?;
    let script = format!("window.__bnoteNativeKey && window.__bnoteNativeKey({json})");
    match webview.eval(script) {
        Ok(()) => Some(()),
        Err(error) => {
            eprintln!("[bnote] native key forwarding failed: {error}");
            None
        }
    }
}

/// Installs the local key monitor once, from the app's main thread.
pub fn install(app: tauri::AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    if !MONITOR.load(Ordering::Acquire).is_null() {
        return;
    }
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let raw = event.as_ptr();
        if REPLAYING.load(Ordering::Acquire) {
            return raw;
        }
        // SAFETY: AppKit hands the monitor a live event on the main thread.
        let event_ref = unsafe { event.as_ref() };
        let flags = event_ref.modifierFlags();
        let capturing = RAW_CAPTURE.load(Ordering::Acquire);
        let command = flags.contains(NSEventModifierFlags::Command)
            || (capturing && is_source_shortcut(flags, event_ref.keyCode()));
        let event_window = event_ref.window(mtm);
        let has_window = event_window.is_some();
        let main_window = capturing
            && event_window
                .as_ref()
                .is_some_and(|window| is_main_window(&app, window));
        let armed = ARMED_GENERATION.load(Ordering::Acquire) != 0;
        match route_key(armed, capturing, false, command, has_window, main_window) {
            KeyRoute::Pass => raw,
            KeyRoute::Hold => {
                let full = HELD.with(|held| held.borrow().len() >= MAX_HELD_KEYS);
                if full {
                    return raw;
                }
                // SAFETY: the event outlives the callback only if we retain it
                // and the monitor returning null consumes the event, so this is
                // the sole owner until the flush replays it.
                let Some(retained) = (unsafe { Retained::retain(raw) }) else {
                    return raw;
                };
                HELD.with(|held| held.borrow_mut().push_back(retained));
                std::ptr::null_mut()
            }
            KeyRoute::Forward => {
                if event_ref.r#type() != NSEventType::KeyDown {
                    return raw;
                }
                match forward_to_page(&app, event_ref) {
                    Some(()) => std::ptr::null_mut(),
                    None => raw,
                }
            }
        }
    });
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::KeyDown | NSEventMask::KeyUp,
            &handler,
        )
    };
    if let Some(monitor) = monitor {
        MONITOR.store(Retained::into_raw(monitor), Ordering::Release);
    }
}

/// Arms the gate for one intent generation. A newer generation replaces the
/// armed value while leaving already-held keys queued: they belong to the
/// latest transition too and must not be released under the old context.
pub fn arm(generation: u64) {
    if MONITOR.load(Ordering::Acquire).is_null() {
        return;
    }
    ARMED_GENERATION.store(generation.wrapping_add(1), Ordering::Release);
}

/// Turns raw key capture on/off. Idempotent and callable from any thread: the
/// monitor reads the flag on the main thread. Capture is independent of the
/// input-source gate; the JS side turns it on only when the focused surface
/// wants raw vim/picker keys.
pub fn set_raw_capture(enabled: bool) {
    RAW_CAPTURE.store(enabled, Ordering::Release);
}

/// Called on the app main thread after the input context accepted the target:
/// disarm this generation and replay every held key in order. A newer intent
/// that armed in the meantime owns the queue, so this generation is ignored.
pub fn flush_for(generation: u64) {
    if let Some(mtm) = MainThreadMarker::new() {
        replay_if_generation(mtm, generation);
    }
}

/// Called on the app main thread when an intent ends without a confirmed
/// context: replay the held keys so a failed or deferred switch never strands
/// user input. A newer generation still owns the queue and is left armed.
pub fn release_for(generation: u64) {
    if let Some(mtm) = MainThreadMarker::new() {
        replay_if_generation(mtm, generation);
    }
}

fn replay_if_generation(mtm: MainThreadMarker, generation: u64) {
    let armed = generation.wrapping_add(1);
    if !generation_matches(ARMED_GENERATION.load(Ordering::Acquire), generation) {
        return;
    }
    if ARMED_GENERATION
        .compare_exchange(armed, 0, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let events: Vec<Retained<NSEvent>> = HELD.with(|held| held.borrow_mut().drain(..).collect());
    if events.is_empty() {
        return;
    }
    REPLAYING.store(true, Ordering::Release);
    let app = NSApplication::sharedApplication(mtm);
    for event in events {
        app.sendEvent(&event);
    }
    REPLAYING.store(false, Ordering::Release);
}

#[cfg(test)]
mod tests {
    use super::{
        generation_matches, is_source_shortcut, key_from_strings, route_key, special_key_name,
        KeyRoute,
    };

    #[test]
    fn only_the_generation_that_armed_the_gate_can_flush_or_release_it() {
        assert!(generation_matches(1, 0));
        assert!(!generation_matches(2, 0));
        assert!(
            !generation_matches(0, 0),
            "a disarmed gate matches no generation"
        );
        assert!(generation_matches(7, 6));
        assert!(
            !generation_matches(6, 6),
            "a stale command cannot release a newer queue"
        );
    }

    #[test]
    fn the_gate_holds_only_plain_keys_while_armed() {
        assert_eq!(
            route_key(true, false, false, false, true, false),
            KeyRoute::Hold
        );
        assert_eq!(
            route_key(false, false, false, false, true, false),
            KeyRoute::Pass
        );
        assert_eq!(
            route_key(true, false, false, true, true, false),
            KeyRoute::Pass,
            "Command chords stay live: menu equivalents and clipboard are not text input"
        );
        assert_eq!(
            route_key(true, false, true, false, true, false),
            KeyRoute::Pass,
            "replayed keys pass through"
        );
        assert_eq!(
            route_key(true, false, false, false, false, false),
            KeyRoute::Pass,
            "window-less events pass"
        );
    }

    #[test]
    fn raw_capture_forwards_main_window_keys_ahead_of_the_gate() {
        assert_eq!(
            route_key(true, true, false, false, true, true),
            KeyRoute::Forward,
            "captured keys do not wait behind a background source transition"
        );
        assert_eq!(
            route_key(false, true, false, false, true, true),
            KeyRoute::Forward
        );
        assert_eq!(
            route_key(false, true, false, true, true, true),
            KeyRoute::Pass,
            "Command chords stay native even while capturing"
        );
        assert_eq!(
            route_key(false, true, false, false, true, false),
            KeyRoute::Pass,
            "capture only owns the main window"
        );
        assert_eq!(
            route_key(true, true, false, false, true, false),
            KeyRoute::Hold,
            "a non-main window falls back to the armed gate"
        );
    }

    #[test]
    fn special_keys_and_control_combinations_map_to_dom_key_names() {
        assert_eq!(special_key_name(53), Some("Escape"));
        assert_eq!(special_key_name(51), Some("Backspace"));
        assert_eq!(special_key_name(125), Some("ArrowDown"));
        assert_eq!(special_key_name(36), Some("Enter"));
        assert_eq!(
            key_from_strings(Some("\u{4}"), Some("d"), true, false).as_deref(),
            Some("d"),
            "Ctrl-d must reach the page as the letter d with ctrlKey"
        );
        assert_eq!(
            key_from_strings(Some("A"), Some("A"), false, false).as_deref(),
            Some("A")
        );
        assert_eq!(
            key_from_strings(Some(""), Some(""), false, false),
            None,
            "a dead key without a character is not forwardable"
        );
    }

    #[test]
    fn the_manual_input_source_shortcut_is_never_captured() {
        use objc2_app_kit::NSEventModifierFlags;
        assert!(is_source_shortcut(NSEventModifierFlags::Control, 49));
        assert!(!is_source_shortcut(NSEventModifierFlags::empty(), 49));
        assert!(!is_source_shortcut(NSEventModifierFlags::Control, 51));
    }
}
