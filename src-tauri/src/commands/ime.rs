use crate::ime_daemon;
use serde::{Deserialize, Serialize};
use std::sync::mpsc;
use tauri::async_runtime::spawn_blocking;

use super::CmdResult;

/// The helper protocol serializes this type as JSON (macOS); the derive is
/// unconditional so every target compiles the same command surface.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InputSourceInfo {
    pub id: String,
    pub name: String,
    pub is_cjk: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetImeOutcome {
    /// Whether the system source moved. false when it was already active, or
    /// when the context hand-off missed and the system select was deferred to
    /// the next context-ready update (the menu bar must not advertise a switch
    /// the WebView did not take).
    pub switched: bool,
    /// The TIS call itself, in milliseconds, as measured inside the helper
    /// process (see docs/PERFORMANCE.md §6). 0 when the select was deferred
    /// because the context did not accept the target.
    pub tis_ms: f64,
    /// Whether the app's own input method context accepted the source before
    /// the system menu bar changed. `Some(false)` is a real failure; `None`
    /// means no input context existed at that instant. In both cases the
    /// system source stays unchanged and the pending intent is retried on the
    /// next window update that exposes a context, not by a timer.
    pub context_applied: Option<bool>,
    /// Main-thread cost of the context hand-off, in milliseconds. The normal
    /// path only writes the selected-source property; the destructive rebuild
    /// is a rare recovery path.
    pub context_ms: f64,
    /// The source the app's input context reports after the attempt. `None`
    /// when no input context exists at that instant. Diagnostic only — the
    /// property mirrors the system change even when the session is stale.
    pub context_source: Option<String>,
}

/// Result of the app-side half of a switch, measured on the main thread.
struct ContextHandoff {
    applied: Option<bool>,
    previous: Option<String>,
    source: Option<String>,
    ms: f64,
    /// A newer intent was registered before this command reached the main
    /// thread: the write was skipped so it cannot overwrite the newer target.
    superseded: bool,
}

/// The helper's system select is a blocking stdin/stdout round trip in the
/// helper process. Commands may now overlap (latest intent wins), so the
/// select leg is serialized here and re-checks the intent while holding the
/// lock: an older command that already passed its hand-off must not move the
/// menu bar after a newer intent exists.
static SYSTEM_SELECT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn select_guard() -> std::sync::MutexGuard<'static, ()> {
    SYSTEM_SELECT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn superseded_outcome(ms: f64) -> SetImeOutcome {
    SetImeOutcome {
        switched: false,
        tis_ms: 0.0,
        context_applied: None,
        context_ms: ms,
        context_source: None,
    }
}

#[cfg(target_os = "macos")]
async fn list_impl() -> CmdResult<Vec<InputSourceInfo>> {
    spawn_blocking(|| ime_daemon::with_client(|c| c.list()))
        .await
        .map_err(|e| format!("join error: {e}"))?
}

#[cfg(not(target_os = "macos"))]
async fn list_impl() -> CmdResult<Vec<InputSourceInfo>> {
    Ok(Vec::new())
}

#[cfg(target_os = "macos")]
async fn current_impl() -> CmdResult<String> {
    spawn_blocking(|| ime_daemon::with_client(|c| c.current()))
        .await
        .map_err(|e| format!("join error: {e}"))?
        .map(|opt| opt.unwrap_or_default())
}

#[cfg(not(target_os = "macos"))]
async fn current_impl() -> CmdResult<String> {
    Err("IME switching is only supported on macOS".into())
}

/// Lists enabled, selectable input sources for the settings picker. The first
/// call (the startup warm-up, see imeWarmUp) also pre-pays the cold TIS select
/// initialization — inside the helper process, off the app's main thread.
#[tauri::command]
pub async fn list_input_sources() -> CmdResult<Vec<InputSourceInfo>> {
    list_impl().await
}

/// Returns the id of the current input source.
#[tauri::command]
pub async fn get_current_input_source() -> CmdResult<String> {
    current_impl().await
}

/// Selects an input source by id.
///
/// The order is the contract:
///
/// 1. hand the source to the app's `NSTextInputContext` first;
/// 2. select the same source for the system in the helper process.
///
/// Step 1 is the one that decides what the WebView types with, so it must be
/// ready before the menu bar advertises success. Doing it after the helper was
/// the source of both bugs bnote saw: AppKit had already mirrored the system
/// value, making the context write a no-op ("menu bar changed, notes did
/// not"), and forcing a session rebuild on every switch tore down the active
/// text session on the path of the next keystroke ("notes area janks").
///
/// A missed context is kept as a generation-stamped pending intent. A one-shot
/// AppKit window-update observer retries it as soon as a context exists, as an
/// ordinary property write: the miss never moved the system source, so no
/// WebView session can be stale and the retry must not rebuild the session
/// (deactivate/activate blocks typing right after focus). The rebuild is
/// reserved for a present context that refused the transition.
///
/// The system select runs only after the context accepted the target. A miss
/// leaves the system source (and the menu bar) on the previous source: the
/// half-switched state — menu bar changed, notes did not — must not be
/// produced in the first place rather than repaired after the fact.
/// Turns native raw key capture on/off. While on, plain keys that belong to
/// the main window are forwarded to the page as synthetic DOM events and never
/// reach the system input method, so vim normal/visual mode and the skill
/// picker keep the writing source active without switching it (see ime_keys.rs).
/// The command is synchronous: the JS side toggles it on focus/mode changes
/// and the monitor must observe the new value before the next key event.
#[tauri::command]
pub fn set_ime_key_capture(enabled: bool) -> CmdResult<()> {
    #[cfg(target_os = "macos")]
    crate::ime_keys::set_raw_capture(enabled);
    #[cfg(not(target_os = "macos"))]
    let _ = enabled;
    Ok(())
}

#[cfg(target_os = "macos")]
fn system_select_allowed(applied: Option<bool>) -> bool {
    applied == Some(true)
}

/// Whether the command must arm the key gate before dispatching the
/// hand-off: only a pending change of the system source can race a key into
/// the old input method. An already-active system source still needs its
/// WebView context checked (AppKit restores a source per context on focus),
/// but a no-op check must not hold the keyboard while the main thread is busy.
#[cfg(target_os = "macos")]
fn arms_before_handoff(system_already: bool) -> bool {
    !system_already
}

/// Whether the main-thread hand-off arms the gate itself: only a real context
/// transition must hold plain keys; when the context already selects the
/// target the hand-off is a no-op and typing stays live.
#[cfg(target_os = "macos")]
fn arms_for_context_write(prearmed: bool, already_selected: bool, rebuild: bool) -> bool {
    !prearmed && (rebuild || !already_selected)
}

/// Whether the helper's system source already equals `id`. A failure reads as
/// "not on target", sending the command down the ordinary switch path.
#[cfg(target_os = "macos")]
async fn system_source_matches(id: &str) -> bool {
    let target = id.to_string();
    let probe = spawn_blocking(move || ime_daemon::with_client(|client| client.current())).await;
    matches!(probe, Ok(Ok(Some(current))) if current == target)
}

#[cfg(target_os = "macos")]
fn release_keys(app: &tauri::AppHandle, generation: u64) {
    if let Err(error) = app.run_on_main_thread(move || crate::ime_keys::release_for(generation)) {
        eprintln!("[bnote] ime key release dispatch failed: {error}");
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn set_input_source(app: tauri::AppHandle, id: String) -> CmdResult<SetImeOutcome> {
    let intent = crate::ime_tis::begin_intent(id.clone())?;
    let generation = intent.generation();
    // The forced focus/click reconcile sends the already-active source on
    // every entry into the box. Probing the system source before arming keeps
    // that no-op from holding the keyboard behind the main thread's event
    // queue: only a real system change arms the gate before dispatch, and a
    // context-only write arms inside the hand-off when it is actually needed.
    let system_already = system_source_matches(&id).await;
    if !crate::ime_tis::intent_is_current(&intent) {
        return Ok(superseded_outcome(0.0));
    }
    let prearmed = arms_before_handoff(system_already);
    if prearmed {
        crate::ime_keys::arm(generation);
    }

    // Context first: the property is still different while the system source
    // has not moved, so AppKit performs one real context transition. A pass
    // that missed the context (either a deferred retry from the context-ready
    // watcher, or the app simply had no context yet) writes the same way; the
    // destructive rebuild is only the retry for a present context whose
    // property transition did not stick.
    let mut handoff =
        match hand_off_context(app.clone(), id.clone(), intent.clone(), false, prearmed).await {
            Ok(handoff) => handoff,
            Err(error) => {
                if let Err(coordinator) = crate::ime_tis::abandon_intent(&intent) {
                    eprintln!("[bnote] ime intent abandon failed: {coordinator}");
                }
                release_keys(&app, generation);
                return Err(error);
            }
        };
    if handoff.superseded {
        release_keys(&app, generation);
        return Ok(superseded_outcome(handoff.ms));
    }
    if handoff.applied == Some(false) {
        // The property did not stick. Retry once before exposing the system
        // source; it is a destructive rebuild only when the property already
        // reads the target (the stale-session case).
        handoff =
            match hand_off_context(app.clone(), id.clone(), intent.clone(), true, prearmed).await {
                Ok(handoff) => handoff,
                Err(error) => {
                    if let Err(coordinator) = crate::ime_tis::abandon_intent(&intent) {
                        eprintln!("[bnote] ime intent abandon failed: {coordinator}");
                    }
                    release_keys(&app, generation);
                    return Err(error);
                }
            };
        if handoff.superseded {
            release_keys(&app, generation);
            return Ok(superseded_outcome(handoff.ms));
        }
    }

    // The context is the authority for typing. Without a confirmed context
    // the helper must not move the system source: the menu bar would say one
    // thing while the WebView types another. Keep the intent pending and wait
    // for AppKit's next window update to expose a real input context.
    if !system_select_allowed(handoff.applied) {
        if let Err(coordinator) = crate::ime_tis::mark_intent_missed(&intent) {
            release_keys(&app, generation);
            return Err(coordinator);
        }
        // No context accepted the target: nothing moved in the WebView, so the
        // held keys must not wait for a retry that belongs to a later window
        // update. Release them to the input machinery that is actually active.
        release_keys(&app, generation);
        arm_context_ready_retry(app);
        eprintln!(
            "[bnote] set_input_source({id}) deferred: context={:?} {} {:.2}ms; system source unchanged",
            handoff.applied,
            handoff.source.as_deref().unwrap_or("<no context>"),
            handoff.ms,
        );
        return Ok(SetImeOutcome {
            switched: false,
            tis_ms: 0.0,
            context_applied: handoff.applied,
            context_ms: handoff.ms,
            context_source: handoff.source,
        });
    }

    if system_already {
        // The system menu bar is already on the target: no helper select is
        // needed and the gate was never armed for this no-op. The context was
        // still verified/reconciled above, which is the part typing depends on.
        if let Err(coordinator) = crate::ime_tis::settle_intent(&intent) {
            release_keys(&app, generation);
            return Err(coordinator);
        }
        release_keys(&app, generation);
        eprintln!(
            "[bnote] set_input_source({id}) -> already active ctx={:?} {} {:.2}ms",
            handoff.applied,
            handoff.source.as_deref().unwrap_or("<no context>"),
            handoff.ms,
        );
        return Ok(SetImeOutcome {
            switched: false,
            tis_ms: 0.0,
            context_applied: handoff.applied,
            context_ms: handoff.ms,
            context_source: handoff.source,
        });
    }

    let select_intent = intent.clone();
    let selected = match spawn_blocking(move || {
        let _guard = select_guard();
        if !crate::ime_tis::intent_is_current(&select_intent) {
            return Ok(None);
        }
        let target = select_intent.target.clone();
        ime_daemon::with_client(|client| client.select(&target)).map(Some)
    })
    .await
    {
        Ok(result) => result,
        Err(error) => Err(format!("join error: {error}")),
    };
    let (switched, tis_ms) = match selected {
        Ok(Some(outcome)) => outcome,
        Ok(None) => {
            release_keys(&app, generation);
            return Ok(superseded_outcome(handoff.ms));
        }
        Err(error) => {
            // The system select never completed. Put the WebView back on its
            // previous source so it cannot be left ahead of the menu bar —
            // unless a newer intent already owns the context.
            if crate::ime_tis::intent_is_current(&intent) {
                if let Some(previous) = handoff.previous.clone() {
                    let rollback =
                        hand_off_context(app.clone(), previous, intent.clone(), false, false).await;
                    match rollback {
                        Ok(handoff) if handoff.superseded => {}
                        Ok(_) => {}
                        Err(rollback) => {
                            eprintln!("[bnote] ime context rollback failed: {rollback}")
                        }
                    }
                }
            }
            if let Err(coordinator) = crate::ime_tis::abandon_intent(&intent) {
                release_keys(&app, generation);
                return Err(format!("{error}; {coordinator}"));
            }
            release_keys(&app, generation);
            return Err(error);
        }
    };

    if handoff.applied == Some(true) {
        if let Err(coordinator) = crate::ime_tis::settle_intent(&intent) {
            release_keys(&app, generation);
            return Err(coordinator);
        }
    } else if let Err(coordinator) = crate::ime_tis::mark_intent_missed(&intent) {
        release_keys(&app, generation);
        return Err(coordinator);
    }
    // The hand-off already flushed on success; this disarms a generation whose
    // queue was empty and is a no-op once a newer intent owns the gate.
    release_keys(&app, generation);

    eprintln!(
        "[bnote] set_input_source({id}) -> switched={switched} tis={tis_ms:.1}ms ctx={:?} {} {:.2}ms",
        handoff.applied,
        handoff.source.as_deref().unwrap_or("<no context>"),
        handoff.ms,
    );
    Ok(SetImeOutcome {
        switched,
        tis_ms,
        context_applied: handoff.applied,
        context_ms: handoff.ms,
        context_source: handoff.source,
    })
}

/// Waits for the current AppKit window update cycle to expose the input
/// context, then retries the latest deferred intent. The watch is one-shot and
/// only exists while a miss is pending; it is not a polling timer.
#[cfg(target_os = "macos")]
fn arm_context_ready_retry(app: tauri::AppHandle) {
    let callback_app = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let notify_app = callback_app.clone();
        let notify = Box::new(move || {
            use tauri::Emitter;
            if let Err(error) = notify_app.emit("bnote:ime-context-ready", ()) {
                eprintln!("[bnote] input source context-ready event failed: {error}");
            }
        });
        if let Err(error) = crate::ime_tis::watch_for_context_ready(notify) {
            eprintln!("[bnote] input source retry watch failed: {error}");
        }
    }) {
        eprintln!("[bnote] input source retry watch dispatch failed: {error}");
    }
}

/// Dispatches the context hand-off to the app's main thread and waits for it.
#[cfg(target_os = "macos")]
async fn hand_off_context(
    app: tauri::AppHandle,
    id: String,
    intent: crate::ime_tis::ImeIntent,
    rebuild: bool,
    prearmed: bool,
) -> CmdResult<ContextHandoff> {
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        if !crate::ime_tis::intent_is_current(&intent) {
            let _ = tx.send(ContextHandoff {
                applied: None,
                previous: None,
                source: None,
                ms: 0.0,
                superseded: true,
            });
            return;
        }
        let started = std::time::Instant::now();
        let previous = crate::ime_tis::context_source_id();
        let already_selected = previous.as_deref() == Some(id.as_str());
        // An unarmed command arms here only for a real context transition:
        // arming on the main thread, immediately before the write, closes the
        // race without holding keys during a no-op context check.
        let context_present = previous.is_some();
        if context_present && arms_for_context_write(prearmed, already_selected, rebuild) {
            crate::ime_keys::arm(intent.generation());
        }
        let applied = crate::ime_tis::apply_context_source(&id, rebuild);
        // Read it back for the trace: "no context" and "context disagrees" are
        // different failures with different owners (retry vs the switch).
        let source = crate::ime_tis::context_source_id();
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        // The context is ready: replay the keys held during the transition
        // before the reply wakes the helper leg (the helper updates the menu
        // bar, which typing does not depend on). Only the current intent owns
        // the gate; a superseded generation leaves the queue to its successor.
        if applied == Some(true) && crate::ime_tis::intent_is_current(&intent) {
            crate::ime_keys::flush_for(intent.generation());
        }
        if let Err(e) = tx.send(ContextHandoff {
            applied,
            previous,
            source,
            ms,
            superseded: false,
        }) {
            eprintln!("[bnote] ime hand-off reply dropped: {e}");
        }
    })
    .map_err(|e| format!("main thread dispatch failed: {e}"))?;
    spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| format!("join error: {e}"))?
        .map_err(|e| format!("context apply failed: {e}"))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn set_input_source(_id: String) -> CmdResult<SetImeOutcome> {
    Err("IME switching is only supported on macOS".into())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{arms_before_handoff, arms_for_context_write, system_select_allowed};

    /// Gate: the system source follows only a context that took the target.
    /// A miss (`None`/`Some(false)`) must leave the menu bar on the previous
    /// source; moving it anyway is the "menu bar changed, notes did not" state.
    #[test]
    fn the_system_source_follows_only_a_confirmed_context() {
        assert!(system_select_allowed(Some(true)));
        assert!(!system_select_allowed(Some(false)));
        assert!(!system_select_allowed(None));
    }

    /// Gate: a redundant forced focus/click (target already active) must not
    /// hold the keyboard while the main thread is busy; only a real system or
    /// context change arms the key gate.
    #[test]
    fn a_no_op_switch_never_holds_keys() {
        assert!(!arms_before_handoff(true));
        assert!(arms_before_handoff(false));
        assert!(!arms_for_context_write(true, false, false));
        assert!(!arms_for_context_write(false, true, false));
        assert!(arms_for_context_write(false, false, false));
        assert!(arms_for_context_write(false, true, true));
    }
}
