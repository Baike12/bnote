use std::ffi::{c_char, c_void};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use core_foundation::base::{CFRelease, TCFType};
use core_foundation::string::CFString;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use objc2_app_kit::{NSApplication, NSStatusWindowLevel, NSWindowStyleMask};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::CGEventFlags;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Window};

use super::{main_window, WindowSnapshot, HARD_ACTIVE, HARD_LOCK, LOCKED, SNAPSHOT};

/// Collection behavior bits (canJoinAllSpaces / stationary / fullScreenAuxiliary).
const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
const STATIONARY: usize = 1 << 4;
const FULLSCREEN_AUXILIARY: usize = 1 << 8;

/// `NSNormalWindowLevel`: the level of a window that is not locked.
const NORMAL_LEVEL: isize = 0;

/// Whether a window found at this level has to be repaired before a lock may
/// snapshot it. Anything but the normal level means an earlier stretch never
/// unlocked; snapshotting that state would record the locked window as the
/// normal one, and every later restore would faithfully reproduce "always on
/// top" -- the exact failure the snapshot exists to prevent.
fn needs_repair(level: isize) -> bool {
    level != NORMAL_LEVEL
}

// Accessibility permission (AXIsProcessTrusted). The hard lock has to
// swallow system-wide key events, and without this permission the event tap
// cannot be created.
//
// The variant with a prompt makes the system show the authorization sheet
// itself when permission is missing (the sheet has an "open System
// Settings" button) -- a bare "permission required" message leaves the user
// with no idea where to click.
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
}

pub fn trusted() -> bool {
    unsafe { AXIsProcessTrusted() }
}

/// Makes macOS show the "bnote wants to control this computer" authorization prompt.
fn prompt_accessibility() {
    unsafe {
        let dict: *mut AnyObject = msg_send![class!(NSMutableDictionary), new];
        let key: *mut AnyObject = msg_send![
            class!(NSString),
            stringWithUTF8String: b"AXTrustedCheckOptionPrompt\0".as_ptr() as *const c_char
        ];
        let value: *mut AnyObject = msg_send![class!(NSNumber), numberWithBool: true];
        let _: () = msg_send![dict, setObject: value, forKey: key];
        let _ = AXIsProcessTrustedWithOptions(dict as *const c_void);
    }
}

mod dock;
mod lock;
mod tap;
mod window;

pub use lock::{is_locked, lock, maybe_refocus, unlock};
pub use tap::{seen_count, set_hard_lock, set_hard_lock_active, swallowed_count};
