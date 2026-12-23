//! macOS native backend for Computer Use: AX tree, ScreenCaptureKit window
//! screenshots, process-directed/system input, and TCC status.

pub mod apps;
pub mod ax;
pub mod capture;
pub mod input;

#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformStatus {
    pub accessibility: bool,
    pub screen_recording: bool,
}

pub fn status() -> PlatformStatus {
    PlatformStatus {
        accessibility: ax::accessibility_trusted(),
        screen_recording: capture::screen_recording_trusted(),
    }
}

pub fn request_permission(kind: &str) -> Result<PlatformStatus, String> {
    match kind {
        "accessibility" => {
            let _ = ax::request_accessibility_prompt();
            Ok(status())
        }
        "screenRecording" => {
            let _ = capture::request_screen_recording();
            Ok(status())
        }
        other => Err(format!(
            "INVALID_ARGUMENT: unknown permission kind \"{other}\" (accessibility / screenRecording)"
        )),
    }
}
