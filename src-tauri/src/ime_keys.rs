//! Key-event gate for a pending input-source transition.
//!
//! The input-source switch is asynchronous: a vim mode change (or the `/`
//! picker closing) reaches the backend over IPC, the async runtime dispatches
//! the AppKit context hand-off to the main thread, and the context property
//! transition itself can block the UI thread for tens of milliseconds. A key
//! the user presses in that window is still dispatched by AppKit against the
//! *old* input method: in normal mode `e`/`b` enter Sogou composition instead
//! of moving the cursor, and the first character after `i` or a skill pick is
//! typed with the wrong source. That is the lag right after a mode change.
//!
//! Invariant: while a latest intent is armed, plain key events for the app are
//! held at the event pump and replayed in order as soon as the main-thread
//! hand-off confirms the WebView's input context took the target. Command
//! chords pass straight through (menu key equivalents and clipboard are not
//! text input), and an intent that misses or fails releases its held keys so
//! they can never stay stuck behind a switch that gave up.
//!
//! The monitor only runs on the main thread: the armed generation and the
//! hand-off flush are both visible there, and the held events live in a
//! main-thread-local queue so the AppKit objects never cross threads.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSEventModifierFlags};

/// Upper bound on held events: a stuck key repeats, and a bounded queue means
/// a long hold cannot grow memory without limit. Past the cap events pass
/// through (the switch is already well past the user's typing rhythm).
const MAX_HELD_KEYS: usize = 64;

/// The armed intent generation plus one; 0 means no transition is pending.
static ARMED_GENERATION: AtomicU64 = AtomicU64::new(0);
/// True while held events are being replayed, so the monitor passes them
/// through instead of re-queueing its own output (and if `sendEvent` re-enters
/// event dispatch).
static REPLAYING: AtomicBool = AtomicBool::new(false);
/// The installed monitor token; kept alive for the process lifetime.
static MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

thread_local! {
    static HELD: RefCell<VecDeque<Retained<NSEvent>>> = const { RefCell::new(VecDeque::new()) };
}

/// Pure decision for the monitor, covered by unit tests without AppKit.
fn holds_event(armed: bool, replaying: bool, command: bool, has_window: bool) -> bool {
    armed && !replaying && !command && has_window
}

/// The armed slot encodes the owning generation plus one (0 = disarmed). A
/// completed command may only release the queue it armed itself.
fn generation_matches(armed: u64, generation: u64) -> bool {
    armed == generation.wrapping_add(1)
}

/// Installs the local key monitor once, from the app's main thread.
pub fn install() {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    if !MONITOR.load(Ordering::Acquire).is_null() {
        return;
    }
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let raw = event.as_ptr();
        let armed = ARMED_GENERATION.load(Ordering::Acquire) != 0;
        if !armed || REPLAYING.load(Ordering::Acquire) {
            return raw;
        }
        // SAFETY: AppKit hands the monitor a live event on the main thread.
        let event_ref = unsafe { event.as_ref() };
        let command = event_ref
            .modifierFlags()
            .contains(NSEventModifierFlags::Command);
        let has_window = event_ref.window(mtm).is_some();
        if !holds_event(armed, false, command, has_window) {
            return raw;
        }
        let full = HELD.with(|held| held.borrow().len() >= MAX_HELD_KEYS);
        if full {
            return raw;
        }
        // SAFETY: the event outlives the callback only if we retain it; the
        // monitor returning null consumes the event, so this is the sole owner
        // until the flush replays it.
        let Some(retained) = (unsafe { Retained::retain(raw) }) else {
            return raw;
        };
        HELD.with(|held| held.borrow_mut().push_back(retained));
        std::ptr::null_mut()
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
    use super::{generation_matches, holds_event};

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
        assert!(holds_event(true, false, false, true));
        assert!(
            !holds_event(false, false, false, true),
            "disarmed passes keys"
        );
        assert!(
            !holds_event(true, false, true, true),
            "Command chords stay live: menu equivalents and clipboard are not text input"
        );
        assert!(
            !holds_event(true, true, false, true),
            "replayed keys pass through"
        );
        assert!(
            !holds_event(true, false, false, false),
            "windowing-less events pass"
        );
    }
}
