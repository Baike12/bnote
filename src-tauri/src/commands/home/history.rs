use super::*;

/// One prompt of `history.jsonl` in the agent home, newest first.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub display: String,
    pub project: String,
    pub session_id: String,
    pub timestamp: u64,
}

/// Recent prompts for the ↑ recall. `project` filters to prompts submitted
/// from that project (a coding session's repository); None = everything.
#[tauri::command]
pub async fn agent_history(
    project: Option<String>,
    limit: Option<u32>,
) -> CmdResult<Vec<HistoryEntry>> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = home::history_file();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return Ok(Vec::new());
        };
        let limit = limit.unwrap_or(50).clamp(1, 500) as usize;
        let mut out: Vec<HistoryEntry> = Vec::new();
        for line in raw.lines().rev() {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            let Some(display) = value.get("display").and_then(|v| v.as_str()) else {
                continue;
            };
            let entry_project = value
                .get("project")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if let Some(wanted) = project.as_deref() {
                if entry_project != wanted {
                    continue;
                }
            }
            out.push(HistoryEntry {
                display: display.to_string(),
                project: entry_project.to_string(),
                session_id: value
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                timestamp: value.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0),
            });
            if out.len() >= limit {
                break;
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}
