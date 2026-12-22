//! Running applications (NSWorkspace) and window geometry (CoreGraphics
//! window list). Window state is the source of truth for snapshot staleness.

use super::super::Rect;
use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{CFGetTypeID, CFRelease, CFTypeRef};
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_foundation_sys::number::{
    kCFNumberDoubleType, CFBooleanGetTypeID, CFBooleanGetValue, CFBooleanRef, CFNumberGetTypeID,
    CFNumberGetValue, CFNumberRef,
};
use core_foundation_sys::string::{CFStringGetTypeID, CFStringRef};
use objc2::rc::Retained;
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::NSArray;
use std::ffi::c_void;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningApp {
    pub bundle_id: String,
    pub name: String,
    pub pid: i32,
    pub active: bool,
}

#[derive(Debug, Clone)]
pub struct WindowInfo {
    pub window_id: u32,
    pub pid: i32,
    pub title: String,
    pub bounds: Rect,
    pub onscreen: bool,
}

fn running_array() -> Retained<NSArray<NSRunningApplication>> {
    NSWorkspace::sharedWorkspace().runningApplications()
}

fn app_info(app: &NSRunningApplication) -> Option<RunningApp> {
    let bundle = app.bundleIdentifier()?.to_string();
    if bundle.is_empty() {
        return None;
    }
    let name = app
        .localizedName()
        .map(|n| n.to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| bundle.clone());
    Some(RunningApp {
        bundle_id: bundle,
        name,
        pid: app.processIdentifier(),
        active: app.isActive(),
    })
}

pub fn list_running_apps() -> Vec<RunningApp> {
    let apps = running_array();
    let mut out = Vec::new();
    for index in 0..apps.count() {
        let app = apps.objectAtIndex(index);
        if let Some(info) = app_info(&app) {
            out.push(info);
        }
    }
    out.sort_by(|a, b| {
        b.active
            .cmp(&a.active)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    out
}

/// Resolves an app by numeric pid, exact bundle id, exact name, or a unique
/// case-insensitive name fragment. Ambiguous fragments fail instead of guessing.
pub fn resolve_app(spec: &str) -> Result<RunningApp, String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err("INVALID_ARGUMENT: missing app (application name or bundle id)".into());
    }
    if let Ok(pid) = spec.parse::<i32>() {
        let apps = list_running_apps();
        if let Some(app) = apps.into_iter().find(|a| a.pid == pid) {
            return Ok(app);
        }
        return Err(format!(
            "APP_NOT_FOUND: no running application with pid={pid}"
        ));
    }
    let apps = list_running_apps();
    if let Some(app) = apps.iter().find(|a| a.bundle_id.eq_ignore_ascii_case(spec)) {
        return Ok(app.clone());
    }
    let exact_name: Vec<&RunningApp> = apps
        .iter()
        .filter(|a| a.name.eq_ignore_ascii_case(spec))
        .collect();
    if exact_name.len() == 1 {
        return Ok(exact_name[0].clone());
    }
    let haystack = spec.to_lowercase();
    let fuzzy: Vec<&RunningApp> = apps
        .iter()
        .filter(|a| a.name.to_lowercase().contains(&haystack))
        .collect();
    match fuzzy.as_slice() {
        [only] => Ok((*only).clone()),
        [] => Err(format!(
            "APP_NOT_FOUND: no running application name or bundle id matches \"{spec}\"; call list_apps first"
        )),
        many => Err(format!(
            "INVALID_ARGUMENT: \"{spec}\" matches multiple applications ({}); use a bundle id",
            many.iter().map(|a| a.bundle_id.as_str()).collect::<Vec<_>>().join(", ")
        )),
    }
}

pub fn frontmost_pid() -> Option<i32> {
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|app| app.processIdentifier())
}

pub fn activate_pid(pid: i32) -> Result<String, String> {
    let apps = running_array();
    for index in 0..apps.count() {
        let app = apps.objectAtIndex(index);
        if app.processIdentifier() == pid {
            let active =
                app.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
            if active {
                let name = app
                    .localizedName()
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| format!("pid={pid}"));
                return Ok(format!("activated {name} (pid={pid})"));
            }
            return Err(format!(
                "ACTIVATION_FAILED: macOS refused to activate pid={pid} (the app may have quit)"
            ));
        }
    }
    Err(format!(
        "APP_NOT_FOUND: no running application with pid={pid}"
    ))
}

/// Launches an application through LaunchServices. The bundle id is validated
/// to a conservative shape so a malformed model argument cannot become a flag.
pub fn launch_bundle(bundle_id: &str) -> Result<String, String> {
    let bundle_id = bundle_id.trim();
    if bundle_id.is_empty()
        || !bundle_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(format!(
            "INVALID_ARGUMENT: invalid bundle_id: \"{bundle_id}\" (example: com.apple.TextEdit)"
        ));
    }
    let output = std::process::Command::new("/usr/bin/open")
        .arg("-b")
        .arg(bundle_id)
        .output()
        .map_err(|e| format!("LAUNCH_FAILED: cannot run open: {e}"))?;
    if output.status.success() {
        Ok(format!(
            "requested launch of {bundle_id}; use list_apps to check when it appears"
        ))
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!(
            "LAUNCH_FAILED: cannot launch {bundle_id}: {}",
            stderr.trim()
        ))
    }
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
    fn CGRectMakeWithDictionaryRepresentation(
        dictionary: CFDictionaryRef,
        rect: *mut CGRect,
    ) -> bool;
    static kCGWindowNumber: CFStringRef;
    static kCGWindowOwnerPID: CFStringRef;
    static kCGWindowName: CFStringRef;
    static kCGWindowBounds: CFStringRef;
    static kCGWindowLayer: CFStringRef;
    static kCGWindowIsOnscreen: CFStringRef;
}

fn dict_number(dict: CFDictionaryRef, key: CFStringRef) -> Option<f64> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key as *const c_void) as CFTypeRef;
        if raw.is_null() || CFGetTypeID(raw) != CFNumberGetTypeID() {
            return None;
        }
        let mut value: f64 = 0.0;
        let ok = CFNumberGetValue(
            raw as CFNumberRef,
            kCFNumberDoubleType,
            &mut value as *mut f64 as *mut c_void,
        );
        ok.then_some(value)
    }
}

fn dict_bool(dict: CFDictionaryRef, key: CFStringRef) -> Option<bool> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key as *const c_void) as CFTypeRef;
        if raw.is_null() || CFGetTypeID(raw) != CFBooleanGetTypeID() {
            return None;
        }
        Some(CFBooleanGetValue(raw as CFBooleanRef))
    }
}

fn dict_string(dict: CFDictionaryRef, key: CFStringRef) -> Option<String> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key as *const c_void) as CFTypeRef;
        if raw.is_null() || CFGetTypeID(raw) != CFStringGetTypeID() {
            return None;
        }
        Some(CFString::wrap_under_get_rule(raw as CFStringRef).to_string())
    }
}

fn dict_rect(dict: CFDictionaryRef, key: CFStringRef) -> Option<Rect> {
    unsafe {
        let raw = CFDictionaryGetValue(dict, key as *const c_void) as CFDictionaryRef;
        if raw.is_null() {
            return None;
        }
        let mut rect = CGRect {
            origin: CGPoint { x: 0.0, y: 0.0 },
            size: CGSize {
                width: 0.0,
                height: 0.0,
            },
        };
        if !CGRectMakeWithDictionaryRepresentation(raw, &mut rect) {
            return None;
        }
        Some(Rect {
            x: rect.origin.x,
            y: rect.origin.y,
            width: rect.size.width,
            height: rect.size.height,
        })
    }
}

/// Window list in the window server's front-to-back order. Only normal-layer
/// windows with a positive geometry are exposed.
pub fn list_windows() -> Vec<WindowInfo> {
    let array = unsafe { CGWindowListCopyWindowInfo(0, 0) };
    if array.is_null() {
        return Vec::new();
    }
    let mut out = Vec::new();
    unsafe {
        let count = CFArrayGetCount(array);
        for index in 0..count.max(0) {
            let dict = CFArrayGetValueAtIndex(array, index as isize) as CFDictionaryRef;
            if dict.is_null() {
                continue;
            }
            let pid = dict_number(dict, kCGWindowOwnerPID).map(|v| v as i32);
            let id = dict_number(dict, kCGWindowNumber).map(|v| v as u32);
            let layer = dict_number(dict, kCGWindowLayer).unwrap_or(0.0);
            let (Some(pid), Some(window_id)) = (pid, id) else {
                continue;
            };
            if layer != 0.0 {
                continue;
            }
            let Some(bounds) = dict_rect(dict, kCGWindowBounds) else {
                continue;
            };
            if bounds.width <= 0.0 || bounds.height <= 0.0 {
                continue;
            }
            let title = dict_string(dict, kCGWindowName)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| format!("window {window_id}"));
            let onscreen = dict_bool(dict, kCGWindowIsOnscreen).unwrap_or(false);
            out.push(WindowInfo {
                window_id,
                pid,
                title,
                bounds,
                onscreen,
            });
        }
        CFRelease(array as CFTypeRef);
    }
    out
}

pub fn windows_for_pid(pid: i32) -> Vec<WindowInfo> {
    list_windows()
        .into_iter()
        .filter(|w| w.pid == pid)
        .collect()
}

pub fn window_info(pid: i32, window_id: u32) -> Option<WindowInfo> {
    windows_for_pid(pid)
        .into_iter()
        .find(|w| w.window_id == window_id)
}
