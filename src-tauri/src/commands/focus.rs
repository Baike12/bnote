//! Focus mode: for a stretch of time bnote is the only thing on screen and the
//! user cannot switch to another app.
//!
//! Three layers stack on top of each other; if any one of them fails, the
//! result is only a degradation and never a broken app:
//!
//! 1. **Fake fullscreen** (window layer): the window fills the current screen
//!    and drops the native decorations. Deliberately **not** using macOS native
//!    fullscreen: native fullscreen owns a Space, and ⌘Tab sends the user into
//!    another app's Space where bnote is not on screen at all -- exactly the
//!    opposite of the goal.
//! 2. **Level exclusivity** (window layer): the level is raised to
//!    `NSStatusWindowLevel` (25) so it sits above the system menu bar (24);
//!    `collectionBehavior` gains `canJoinAllSpaces` + `fullScreenAuxiliary` +
//!    `stationary` -- switching Spaces or fullscreening another app still leaves
//!    bnote on top of that Space.
//! 3. **Focus steal-back**: whenever the app loses focus it is pulled back, so
//!    the app the user switched to never gets input. Taking the lock also
//!    claims activation at once: a scheduled block can start while another app
//!    is active, and an unkeyed window would keep the keyboard there and make
//!    WebKit drop every cursor request (`isViewWindowActive`). The steal-back
//!    listener only answers a focus loss, never that initial gap.
//!
//! On top of that sits a **hard lock**: a CGEventTap swallows the chords macOS
//! acts on before any app sees them (⌘Tab / ⌘Space / Mission Control / Spaces),
//! the only way to make "I pressed it and nothing happened" real; it needs
//! Accessibility permission, and without it only the three layers above apply.
//! App chords stay out of it: ⌘Q is `app.quit` in bnote's keybinding layer and
//! quits through the flush-then-destroy path like the menu's Quit item. A quit
//! does not break the promise -- the timer state and `endsAt` are on disk, so
//! reopening the app resumes the session and re-locks the screen (⌘⌥Esc force
//! quit cannot be blocked for the same reason).
//!
//! The hard lock covers the mouse too: when the Dock auto-hides, hovering the
//! bottom edge of the screen raises the Dock **above** the fullscreen window
//! (the window level cannot hold it down, level 25 does not help either), so
//! clicking a Dock icon still switches away. Hence the tap is also attached to
//! mouse-down: when the press lands inside the visible Dock strip, the whole
//! gesture (Down/Dragged/Up) is swallowed. The strip is polled from a separate
//! thread through the Accessibility API (AX) -- AX is synchronous IPC, and
//! calling it inside the tap callback would time the callback out and get the
//! tap disabled by the system; the callback itself only does an in-memory read
//! and a coordinate comparison.
//!
//! Restore discipline: before locking, snapshot the level / collectionBehavior
//! / styleMask / inner size / position, and on unlock restore each item one by
//! one. Missing a single item leaves the window permanently unable to behave
//! normally (other apps stay pinned under bnote, and the user cannot tell
//! why), so the snapshot and the restore live in the same module and on the
//! same code path.
//!
//! **The window level is the truth.** `locked` is read back from the native
//! level instead of a store flag, a lock repairs a window it finds still raised
//! before taking its own snapshot, and an unlock never reports success without
//! restoring. Each of those three was a way the window used to stay at level 25
//! above every other app while the frontend believed the session had ended.
//!
//! The stylesheet has a matching constraint: the styleMask carries
//! `FullSizeContentView` (macOS's overlay title bar), so the restore must use
//! the snapshot's **original** value and never `set_decorations(true)` -- tao's
//! `true` branch only yields Closable|Miniaturizable|Resizable|Titled, which
//! strips the overlay title bar and leaves a native title bar at the top of the
//! window.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::AppHandle;

use super::CmdResult;
use crate::main_window;

/// Current focus mode state (read back by the frontend).
#[derive(Serialize, Clone, Copy, Debug, Default)]
pub struct FocusStatus {
    /// Whether the fake-fullscreen lock is on.
    pub locked: bool,
    /// Whether the hard lock is **armed** (the user turned the switch on, meaning
    /// "swallow system-wide shortcuts during a focus session").
    pub hard_lock: bool,
    /// Whether the hard lock is **actively intercepting**: true only while a
    /// pomodoro is running.
    /// Armed is not the same as intercepting: outside a focus session ⌘Tab must
    /// keep working as usual.
    pub hard_active: bool,
    /// Whether Accessibility permission has been granted -- the precondition for
    /// the hard lock. Without it the hard lock cannot be armed.
    pub trusted: bool,
    /// How many key events the hard lock's tap has seen (not a count of swallowed
    /// events; just evidence that the tap is alive).
    pub seen: u32,
    /// How many key events the hard lock swallowed.
    pub swallowed: u32,
}

/// Window snapshot taken before locking; restored item by item on unlock.
#[derive(Debug, Clone, Copy)]
struct WindowSnapshot {
    level: isize,
    behavior: usize,
    style_mask: usize,
    /// Inner size (logical pixels).
    inner: (f64, f64),
    /// Window position (logical pixels).
    pos: (f64, f64),
}

static LOCKED: AtomicBool = AtomicBool::new(false);
static HARD_LOCK: AtomicBool = AtomicBool::new(false);
static HARD_ACTIVE: AtomicBool = AtomicBool::new(false);
static SNAPSHOT: Mutex<Option<WindowSnapshot>> = Mutex::new(None);

/// Reports the current focus mode state.
///
/// `locked` is read from the window: a flag can disagree with the window (an
/// unlock that did not reach it, a window restored outside this module), and a
/// stale `false` makes the frontend save the locked full-screen geometry as the
/// user's window size (`src/lib/windowState.ts`) and stop repairing the lock.
/// The static below is only the cheap mirror used by the focus steal-back.
#[tauri::command]
pub fn focus_status(app: AppHandle) -> CmdResult<FocusStatus> {
    let locked = mac::is_locked(&app);
    LOCKED.store(locked, Ordering::Relaxed);
    Ok(FocusStatus {
        locked,
        hard_lock: HARD_LOCK.load(Ordering::Relaxed),
        hard_active: HARD_ACTIVE.load(Ordering::Relaxed),
        trusted: mac::trusted(),
        seen: mac::seen_count(),
        swallowed: mac::swallowed_count(),
    })
}

/// Enters the lock: fake fullscreen + level exclusivity + focus steal-back.
/// Idempotent no-op when the window is already locked.
#[tauri::command]
pub fn focus_lock(app: AppHandle) -> CmdResult<FocusStatus> {
    if !mac::is_locked(&app) {
        mac::lock(&app)?;
    }
    focus_status(app)
}

/// Leaves the lock: puts every snapshotted item back exactly as it was.
///
/// Unconditional and idempotent: the native window is the truth.
#[tauri::command]
pub fn focus_unlock(app: AppHandle) -> CmdResult<FocusStatus> {
    // Disarm the steal-back **before** the window is touched. The restore
    // itself resigns key (style mask, level, frame), and a guard that is still
    // armed answers that with `set_focus()` in the middle of the restore — the
    // window is pulled forward while it is being put back, which is the focus
    // ping-pong that reads as "the app froze when the stretch ended". The
    // status read below re-derives the flag from the window, so a restore that
    // failed leaves it armed again.
    LOCKED.store(false, Ordering::Relaxed);
    mac::unlock(&app)?;
    focus_status(app)
}

/// Arms or disarms the hard lock (swallowing system-wide shortcuts).
///
/// Arming alone intercepts nothing: real key swallowing starts when a pomodoro
/// runs (`focus_set_hard_lock_active`). Outside a focus session ⌘Tab must keep
/// working as usual -- otherwise "turn on the hard lock" would mean trapping
/// the user inside the app.
///
/// Without Accessibility permission this reports the error instead of degrading
/// silently: the user would think the app was locked while ⌘Tab still works,
/// which is worse than being told up front that it cannot be locked.
#[tauri::command]
pub fn focus_set_hard_lock(app: AppHandle, enabled: bool) -> CmdResult<FocusStatus> {
    mac::set_hard_lock(enabled)?;
    HARD_LOCK.store(enabled, Ordering::Relaxed);
    if !enabled {
        // Disarming stops immediately: the lock must not stay on until the end
        // of the current session.
        mac::set_hard_lock_active(false)?;
        HARD_ACTIVE.store(false, Ordering::Relaxed);
    }
    focus_status(app)
}

/// Toggles real interception when a pomodoro starts or ends. The frontend
/// passes true only while the timer runs.
#[tauri::command]
pub fn focus_set_hard_lock_active(app: AppHandle, active: bool) -> CmdResult<FocusStatus> {
    if active && !HARD_LOCK.load(Ordering::Relaxed) {
        return Err("NOT_ARMED: 硬锁没有武装,不需要拦截".into());
    }
    mac::set_hard_lock_active(active)?;
    HARD_ACTIVE.store(active, Ordering::Relaxed);
    focus_status(app)
}

/// Installs the "steal focus back" listener. Call once from setup.
pub fn install_focus_guard(app: &AppHandle) {
    let Some(window) = main_window(app) else {
        return;
    };
    let guard = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Focused(false)) {
            mac::maybe_refocus(&guard);
        }
    });
}

#[cfg(target_os = "macos")]
mod mac;

#[cfg(not(target_os = "macos"))]
mod mac {
    use tauri::{AppHandle, Window};

    pub fn trusted() -> bool {
        false
    }

    pub fn lock(_app: &AppHandle) -> Result<(), String> {
        Err("UNSUPPORTED: 专注模式目前只做了 macOS".into())
    }

    pub fn unlock(_app: &AppHandle) -> Result<(), String> {
        Ok(())
    }

    pub fn set_hard_lock(_enabled: bool) -> Result<(), String> {
        Err("UNSUPPORTED: 硬锁目前只做了 macOS".into())
    }

    pub fn set_hard_lock_active(_active: bool) -> Result<(), String> {
        Err("UNSUPPORTED: 硬锁目前只做了 macOS".into())
    }

    pub fn maybe_refocus(_window: &Window) {}
}
