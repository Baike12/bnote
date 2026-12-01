//! The hard-lock event tap.

use super::dock::*;
use super::*;

// ---- Hard lock (CGEventTap) -----------------------------------------------

/// The event tap's MachPort; used to enable/disable the tap when the hard
/// lock is turned on or off.
static TAP_PORT: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

/// Whether the system authorization sheet has already been shown. Each
/// process shows it only once: toggling the switch would otherwise re-prompt
/// every time, and macOS only ever prompts once per app anyway -- the
/// "grant access" button in the UI covers the retry.
static PROMPTED: AtomicBool = AtomicBool::new(false);

/// Number of key events the tap has seen / number of key events it swallowed.
///
/// These two counters are the evidence that the hard lock is actually alive:
/// synthesized events travel through the injection channel and the tap never
/// sees them, only real keyboard events get in -- if the counters do not
/// move, the tap was never created or the system disabled it.
static SEEN: AtomicU32 = AtomicU32::new(0);
static SWALLOWED: AtomicU32 = AtomicU32::new(0);

pub fn seen_count() -> u32 {
    SEEN.load(Ordering::Relaxed)
}

pub fn swallowed_count() -> u32 {
    SWALLOWED.load(Ordering::Relaxed)
}

/// Combinations the hard lock swallows: key code (ANSI layout) -> the
/// modifiers that must be held down at the same time.
///
/// One group, nothing else: the **chords macOS acts on before any app sees
/// them** -- ⌘Tab (switch app), ⌘Space (Spotlight), ⌘` (switch windows of
/// the same app), ⌃↑/⌃↓ (Mission Control), ⌃⌘←/→ (switch Space). The
/// HID-level tap is the only thing that can stop them: by the time an app
/// could ignore the key, the system has already switched away.
///
/// App chords are deliberately **not** listed: `lib.rs::install_menu`
/// (f6b6b44) gives the menu no key equivalent for them, so ⌘H / ⌘M / ⌘W /
/// ⌘Q reach the webview as ordinary app chords and belong to the keybinding
/// layer -- ⌘M is `edit.insert-math-block`, ⌘W `region.focus-agent` in the
/// notes region, ⌘Q `app.quit`. Swallowing them here killed those bindings
/// during a session, and nothing needs blocking: a menu that owns no chord
/// cannot hide or close the window on its own. Quitting mid-stretch is not
/// an escape either -- the timer state and `endsAt` are on disk, so the
/// next launch resumes the session and re-locks.
const BLOCKED: &[(u64, u64)] = &[
    (48, CGEventFlags::MaskCommand.0),  // Tab
    (49, CGEventFlags::MaskCommand.0),  // Space
    (50, CGEventFlags::MaskCommand.0),  // `
    (126, CGEventFlags::MaskControl.0), // Up (Mission Control)
    (125, CGEventFlags::MaskControl.0), // Down
    (
        123,
        CGEventFlags::MaskControl.0 | CGEventFlags::MaskCommand.0,
    ), // Left (switch Space)
    (
        124,
        CGEventFlags::MaskControl.0 | CGEventFlags::MaskCommand.0,
    ), // Right
];

fn should_swallow(code: i64, flags: u64) -> bool {
    BLOCKED
        .iter()
        .any(|(key, need)| code == *key as i64 && flags & need == *need)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CMD: u64 = CGEventFlags::MaskCommand.0;

    #[test]
    fn a_raised_window_is_repaired_before_it_is_snapshotted() {
        // Normal level: nothing to repair.
        assert!(!needs_repair(NORMAL_LEVEL));
        // The locked level and any other raised level mean the previous
        // stretch never unlocked; snapshotting it would store the locked
        // state as the normal one (the "always on top" bug).
        assert!(needs_repair(NSStatusWindowLevel));
        assert!(needs_repair(3)); // NSFloatingWindowLevel
    }

    #[test]
    fn swallows_only_the_chords_macos_handles_itself() {
        // System-handled chords: only the HID tap can stop them.
        for code in [48i64, 49, 50] {
            assert!(should_swallow(code, CMD), "⌘ code {code} must be swallowed");
        }
        // App chords the menu no longer claims: swallowing these would kill
        // the user's own bindings (⌘M math block, ⌘W region.focus-agent,
        // ⌘Q app.quit).
        for code in [4i64, 46, 13, 12] {
            assert!(
                !should_swallow(code, CMD),
                "⌘ code {code} must not be swallowed"
            );
        }
        // The control chords need Control; ⌘ alone must not match.
        assert!(!should_swallow(126, CMD));
        assert!(!should_swallow(123, 0));
    }
}

/// The event tap's callback: a blocked combination returns null, which eats
/// the event.
///
/// macOS disables the tap when the callback times out or the user generates
/// too much input (`kCGEventTapDisabledBy...`), which makes the hard lock
/// fail silently -- so the tap has to be re-enabled.
unsafe extern "C-unwind" fn tap_callback(
    _proxy: objc2_core_graphics::CGEventTapProxy,
    event_type: objc2_core_graphics::CGEventType,
    event: std::ptr::NonNull<objc2_core_graphics::CGEvent>,
    _user_info: *mut c_void,
) -> *mut objc2_core_graphics::CGEvent {
    use objc2_core_graphics::{CGEvent, CGEventField, CGEventType};

    const DISABLED_BY_TIMEOUT: u32 = 0xFFFF;
    const DISABLED_BY_USER_INPUT: u32 = 0xFFFE;

    if event_type.0 == DISABLED_BY_TIMEOUT || event_type.0 == DISABLED_BY_USER_INPUT {
        set_tap_enabled(true);
        return event.as_ptr();
    }
    if !HARD_LOCK.load(Ordering::Relaxed) || !HARD_ACTIVE.load(Ordering::Relaxed) {
        return event.as_ptr();
    }
    let et = event_type.0;
    let keyboard = et == CGEventType::KeyDown.0 || et == CGEventType::KeyUp.0;
    if !keyboard {
        // Mouse: only press/release/drag matter; everything else (scroll,
        // movement) passes through untouched.
        let down = et == CGEventType::LeftMouseDown.0
            || et == CGEventType::RightMouseDown.0
            || et == CGEventType::OtherMouseDown.0;
        let up = et == CGEventType::LeftMouseUp.0
            || et == CGEventType::RightMouseUp.0
            || et == CGEventType::OtherMouseUp.0;
        let dragged = et == CGEventType::LeftMouseDragged.0
            || et == CGEventType::RightMouseDragged.0
            || et == CGEventType::OtherMouseDragged.0;
        if !(down || up || dragged) {
            return event.as_ptr();
        }
        let event_ref = unsafe { event.as_ref() };
        if down {
            let hit = in_dock_band(CGEvent::location(Some(event_ref)));
            DOCK_GESTURE.store(hit, Ordering::Relaxed);
            if hit {
                return std::ptr::null_mut();
            }
            return event.as_ptr();
        }
        // The press landed on the Dock: swallow the whole gesture. Reset
        // on release.
        if DOCK_GESTURE.load(Ordering::Relaxed) {
            if up {
                DOCK_GESTURE.store(false, Ordering::Relaxed);
            }
            return std::ptr::null_mut();
        }
        return event.as_ptr();
    }
    let event_ref = unsafe { event.as_ref() };
    let flags = CGEvent::flags(Some(event_ref)).0;
    let code = CGEvent::integer_value_field(Some(event_ref), CGEventField::KeyboardEventKeycode);
    SEEN.fetch_add(1, Ordering::Relaxed);
    if should_swallow(code, flags) {
        SWALLOWED.fetch_add(1, Ordering::Relaxed);
        return std::ptr::null_mut();
    }
    event.as_ptr()
}

fn set_tap_enabled(enabled: bool) {
    let ptr = TAP_PORT.load(Ordering::Acquire);
    if ptr.is_null() {
        return;
    }
    // The mouse-up can be missed between disabling and re-enabling the tap:
    // the gesture state must not survive across segments, or the next drag
    // would be swallowed.
    DOCK_GESTURE.store(false, Ordering::Relaxed);
    unsafe {
        let port = &*(ptr as *const objc2_core_foundation::CFMachPort);
        objc2_core_graphics::CGEvent::tap_enable(port, enabled);
    }
}

/// Arms the hard lock: only checks permission, **does not create the tap**.
///
/// Real interception is turned on by `set_hard_lock_active` when a pomodoro
/// starts -- arming only expresses the intent "I agree to swallow
/// system-wide shortcuts during a focus session"; it does not change whether
/// the user can switch away right now.
pub fn set_hard_lock(enabled: bool) -> Result<(), String> {
    if !enabled {
        return Ok(());
    }
    if !trusted() {
        // Show the system authorization sheet first, then report the error:
        // once the user allows it, the frontend re-checks the permission
        // when the window comes back to the foreground and arms the hard
        // lock automatically -- no second trip to the switch.
        if !PROMPTED.swap(true, Ordering::Relaxed) {
            prompt_accessibility();
        }
        return Err(
            "NEEDS_ACCESSIBILITY: 硬锁需要辅助功能权限(已弹出系统授权提示,允许后自动打开)".into(),
        );
    }
    Ok(())
}

/// Starts/stops real interception. The frontend toggles it when a pomodoro
/// starts (and stops).
///
/// Stop: turn the tap off -- the thread stays, the tap stays, so the next
/// start does not have to rebuild it. Start: make sure the tap exists and
/// is enabled. Without permission it does not prompt (starting a session
/// must not raise a system sheet) and just reports the error.
pub fn set_hard_lock_active(active: bool) -> Result<(), String> {
    if !active {
        set_tap_enabled(false);
        return Ok(());
    }
    if !trusted() {
        return Err("NEEDS_ACCESSIBILITY: 硬锁需要辅助功能权限,这一段番茄钟不会拦截切换".into());
    }
    ensure_tap()?;
    ensure_dock_watch();
    set_tap_enabled(true);
    Ok(())
}

/// Builds the event tap once, on a dedicated thread's run loop (it does not
/// take the main thread).
fn ensure_tap() -> Result<(), String> {
    use objc2_core_graphics::{
        CGEvent, CGEventMask, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
        CGEventType,
    };

    if !TAP_PORT.load(Ordering::Acquire).is_null() {
        return Ok(());
    }

    // Keys and mouse: the keyboard swallows system-wide shortcuts, the Dock
    // mouse gestures block click-away. Mouse movement is not hooked: every
    // move entering the callback is pointless.
    //
    // An enabled HID tap routes **every masked event of every app** through
    // this thread before delivery, so the mask is a per-keystroke tax on the
    // whole system. Only events that can change a decision belong in it:
    // - KeyDown carries the chord (`should_swallow` reads code + flags);
    //   macOS acts on the press, so a swallowed KeyUp never decides
    //   anything — dropping it halves the keyboard traffic.
    // - FlagsChanged is never consumed by any branch (a modifier-only event
    //   is neither a chord nor a Dock gesture) — routing it here only delays
    //   the user's modifiers (including the Chinese IME's Ctrl+Space).
    let mask: CGEventMask = (1u64 << CGEventType::KeyDown.0)
        | (1u64 << CGEventType::LeftMouseDown.0)
        | (1u64 << CGEventType::LeftMouseUp.0)
        | (1u64 << CGEventType::LeftMouseDragged.0)
        | (1u64 << CGEventType::RightMouseDown.0)
        | (1u64 << CGEventType::RightMouseUp.0)
        | (1u64 << CGEventType::RightMouseDragged.0)
        | (1u64 << CGEventType::OtherMouseDown.0)
        | (1u64 << CGEventType::OtherMouseUp.0)
        | (1u64 << CGEventType::OtherMouseDragged.0);

    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    std::thread::Builder::new()
        .name("bnote-hard-lock".into())
        .spawn(move || {
            let created = (|| -> Result<(), String> {
                let tap = unsafe {
                    CGEvent::tap_create(
                        // HID level (before the window server): only this
                        // level can make "I pressed it and nothing happened"
                        // real. The session level is too late -- the ⌘Tab
                        // switch has already happened by then, so swallowing
                        // the key only keeps the app from receiving it while
                        // the app has already switched away.
                        CGEventTapLocation::HIDEventTap,
                        CGEventTapPlacement::HeadInsertEventTap,
                        CGEventTapOptions::Default,
                        mask,
                        Some(tap_callback),
                        std::ptr::null_mut(),
                    )
                }
                .ok_or("TAP_FAILED: 事件 tap 建不起来(辅助功能权限没给?)")?;
                let port = objc2_core_foundation::CFRetained::as_ptr(&tap).as_ptr() as *mut c_void;
                TAP_PORT.store(port, Ordering::Release);
                let Some(source) = objc2_core_foundation::CFMachPort::new_run_loop_source(
                    None,
                    Some(tap.as_ref()),
                    0,
                ) else {
                    return Err("TAP_FAILED: run loop source 建不起来".into());
                };
                let Some(loop_) = objc2_core_foundation::CFRunLoop::current() else {
                    return Err("TAP_FAILED: 拿不到当前 run loop".into());
                };
                // The mode must be kCFRunLoopDefaultMode: passing NULL makes
                // CFRunLoopAddSource crash inside CoreFoundation
                // (CFRunLoopCopyMode -> CFHash -> SIGTRAP, measured).
                loop_.add_source(Some(source.as_ref()), unsafe {
                    objc2_core_foundation::kCFRunLoopDefaultMode
                });
                Ok(())
            })();
            let _ = tx.send(created);
            // The thread parks on this run loop; the tap's callback runs on
            // this thread.
            objc2_core_foundation::CFRunLoop::run();
        })
        .map_err(|e| format!("TAP_THREAD: {}", e))?;

    rx.recv_timeout(Duration::from_secs(3))
        .map_err(|e| format!("TAP_TIMEOUT: {}", e))?
}
