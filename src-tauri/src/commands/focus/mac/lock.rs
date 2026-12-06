//! Lock, unlock and the refocus repair.

use super::window::*;
use super::*;

pub fn is_locked(app: &AppHandle) -> bool {
    window_level(app) == Some(NSStatusWindowLevel)
}

pub fn lock(app: &AppHandle) -> Result<(), String> {
    let app = app.clone();
    let inner_app = app.clone();
    let guard_app = app.clone();
    on_main_thread(&app, move || {
        let win = main_window(&inner_app).ok_or("NO_WINDOW: 主窗口不在")?;
        let ns = win.ns_window().map_err(|e| format!("ns_window: {e}"))? as *mut AnyObject;

        // A raised level means the previous stretch never unlocked. Repair
        // the window first, so the snapshot below records the normal state
        // and not a locked one.
        if needs_repair(native_level(ns)) {
            restore(&guard_app, &win, ns)?;
        }

        let scale = win.scale_factor().unwrap_or(1.0);
        // Every step's error carries the step name: the frontend shows the
        // message verbatim, so a failed lock names the exact native call.
        let inner = win
            .inner_size()
            .map_err(|e| format!("inner_size: {e}"))?
            .to_logical::<f64>(scale);
        let pos = win
            .outer_position()
            .map_err(|e| format!("outer_position: {e}"))?
            .to_logical::<f64>(scale);

        // Snapshot: restored item by item on unlock; missing a single item
        // is an incident.
        let snap = WindowSnapshot {
            level: native_level(ns),
            behavior: native_behavior(ns),
            style_mask: native_style_mask(ns),
            inner: (inner.width, inner.height),
            pos: (pos.x, pos.y),
        };

        // Strip the decorations first: once they are gone inner size ==
        // outer size, so filling the screen is exact (otherwise it would
        // fall short by a strip). The mask change drops the first
        // responder, so the keyboard has to be handed back right after it.
        set_style_mask(ns, borderless_mask());
        hand_keyboard_back(&guard_app, ns);

        // Fill the current screen (the whole thing, including the menu bar
        // strip -- level 25 covers the menu bar, so the picture really is
        // only bnote). With a single display, the current one is it.
        let monitor = win
            .current_monitor()
            .map_err(|e| format!("current_monitor: {e}"))?
            .or(win
                .primary_monitor()
                .map_err(|e| format!("primary_monitor: {e}"))?)
            .ok_or("NO_MONITOR: 找不到屏幕")?;
        let m_scale = win.scale_factor().unwrap_or(1.0);
        let m_size = monitor.size().to_logical::<f64>(m_scale);
        let m_pos = monitor.position().to_logical::<f64>(m_scale);
        win.set_size(LogicalSize::new(m_size.width, m_size.height))
            .map_err(|e| format!("set_size: {e}"))?;
        win.set_position(LogicalPosition::new(m_pos.x, m_pos.y))
            .map_err(|e| format!("set_position: {e}"))?;

        // Level exclusivity: above the system menu bar (24); across Spaces
        // and accompanying fullscreen, so it stays on top wherever the user
        // goes.
        set_native_level(ns, NSStatusWindowLevel);
        set_native_behavior(
            ns,
            snap.behavior | CAN_JOIN_ALL_SPACES | STATIONARY | FULLSCREEN_AUXILIARY,
        );

        // The lock owns the screen, so it claims activation too. A scheduled
        // block can start while another app is active; without this the window
        // covers the screen but is neither key nor active, so keystrokes still
        // go to the app behind it and WebKit drops every cursor request
        // (`PageClientImpl::setCursor` requires `isViewWindowActive`). The
        // focus guard only answers a focus loss, never this initial gap.
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            let application = NSApplication::sharedApplication(mtm);
            if application.modalWindow().is_none() {
                let _: () =
                    unsafe { msg_send![ns, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()] };
                // `activate()` is best effort ("if possible", with no guarantee
                // that the app becomes active); a focus lock cannot be denied,
                // so use the forcing variant the window stack itself uses
                // (tao's `set_focus`). The replacement's cooperative rules are
                // exactly what a lock has to override.
                #[allow(deprecated)]
                application.activateIgnoringOtherApps(true);
            }
        }

        *SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner()) = Some(snap);
        // The window just moved and resized under a stationary pointer; WebKit
        // recomputes the cursor only on a mouse move or a cursor style change,
        // so ask for the hit test again.
        crate::commands::cursor::refresh_at_pointer();
        Ok(())
    })
}

/// Puts the window back into a normal state: the snapshot item by item when
/// there is one, and the bare minimum (normal level, our collection bits
/// removed) when there is not.
///
/// Shared by unlock and by a lock that finds the window still raised, so
/// there is exactly one restore path. The snapshot is only cleared by the
/// caller when every step succeeded: a restore that failed must stay
/// retryable.
///
/// Every step is skipped when the window already holds the target value:
/// each AppKit mutation here resizes or re-lays the webview, and the end of
/// a stretch is in the middle of the user's work -- a redundant mutation is
/// a visible reflow and a WebKit relayout for nothing.
fn restore(app: &AppHandle, win: &Window, ns: *mut AnyObject) -> Result<(), String> {
    let snap = *SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner());
    match snap {
        Some(snap) => {
            // Decorations: put the snapshotted styleMask back verbatim
            // (with the FullSizeContentView overlay title bar). Use our own
            // synchronous path so tao's asynchronous change cannot
            // overwrite it.
            if native_style_mask(ns) != snap.style_mask {
                set_style_mask(ns, snap.style_mask);
                hand_keyboard_back(app, ns);
            }

            if native_level(ns) != snap.level {
                set_native_level(ns, snap.level);
            }
            if native_behavior(ns) != snap.behavior {
                set_native_behavior(ns, snap.behavior);
            }

            win.set_size(LogicalSize::new(snap.inner.0, snap.inner.1))
                .map_err(|e| format!("set_size: {e}"))?;
            win.set_position(LogicalPosition::new(snap.pos.0, snap.pos.1))
                .map_err(|e| format!("set_position: {e}"))?;
        }
        None => {
            // No snapshot to restore: the locked geometry is gone, but a
            // window left above every other app is worse. Drop the level and
            // remove exactly the collection bits we added.
            if native_level(ns) != NORMAL_LEVEL {
                set_native_level(ns, NORMAL_LEVEL);
            }
            let behavior =
                native_behavior(ns) & !(CAN_JOIN_ALL_SPACES | STATIONARY | FULLSCREEN_AUXILIARY);
            if behavior != native_behavior(ns) {
                set_native_behavior(ns, behavior);
            }
        }
    }
    Ok(())
}

pub fn unlock(app: &AppHandle) -> Result<(), String> {
    let app = app.clone();
    let inner_app = app.clone();
    let guard_app = app.clone();
    on_main_thread(&app, move || {
        // A missing window is an error, never a success: reporting "ok" here
        // is what left the window at level 25 above every other app while the
        // frontend believed the session had ended.
        let win = main_window(&inner_app).ok_or("NO_WINDOW: 主窗口不在")?;
        let ns = win.ns_window().map_err(|e| format!("ns_window: {e}"))? as *mut AnyObject;

        restore(&guard_app, &win, ns)?;
        *SNAPSHOT.lock().unwrap_or_else(|e| e.into_inner()) = None;
        // The restore puts the old frame back under a stationary pointer (the
        // break between two cycles, or the end of a stretch): the element under
        // it changed without a mouse move, so the cursor must be re-hit-tested.
        crate::commands::cursor::refresh_at_pointer();
        Ok(())
    })
}

/// Focus steal-back: pulls bnote back to the foreground so the app the
/// user switched to gets no input.
///
/// A native modal sheet (pick repository / pick file) resigns the app as
/// key on its own, and pulling focus back then fights the dialog -- reject
/// that case with `modalWindow`. When the window is minimized or hidden,
/// tao's `set_focus` does nothing by itself, so a minimized window is never
/// popped back up.
pub fn maybe_refocus(window: &Window) {
    if !LOCKED.load(Ordering::Relaxed) {
        return;
    }
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    if app.modalWindow().is_some() {
        return;
    }
    if !app.isActive() {
        let _ = window.set_focus();
    }
}
