//! Provider quota lookups for the composer footnote.
//!
//! Two gateway families are configured daily:
//! - LiteLLM proxies (Annto): `GET <base>/v1/key/quota` returns `usagePercent`.
//! - MiniMax coding plan: `GET <origin>/v1/coding_plan/remains` returns the
//!   interval and weekly remaining percentages per model.
//! The result is normalized to "remaining percent" (0..100) plus the windows
//! behind it, so the UI only prints one number and its detail is the tooltip.

use super::models::ProviderEntry;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const QUOTA_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub label: String,
    pub remaining_percent: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuota {
    pub provider_id: String,
    pub provider_name: String,
    /// The limiting window's remaining share (0..100).
    pub remaining_percent: f64,
    pub windows: Vec<QuotaWindow>,
}

fn clamp_percent(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 100.0)
    } else {
        0.0
    }
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// MiniMax coding plan response → (limiting remaining %, per-window details).
pub fn parse_minimax(body: &Value) -> Result<(f64, Vec<QuotaWindow>), String> {
    if let Some(code) = number(body.pointer("/base_resp/status_code")) {
        if code != 0.0 {
            let msg = body
                .pointer("/base_resp/status_msg")
                .and_then(|v| v.as_str())
                .unwrap_or("未知错误");
            return Err(format!("MINIMAX_QUOTA: {msg}"));
        }
    }
    let rows = body
        .get("model_remains")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "MINIMAX_QUOTA: 响应缺少 model_remains".to_string())?;
    let entry = rows
        .iter()
        .find(|row| row.get("model_name").and_then(|v| v.as_str()) == Some("general"))
        .or_else(|| {
            rows.iter()
                .find(|row| row.get("model_name").and_then(|v| v.as_str()) != Some("video"))
        })
        .or_else(|| rows.first())
        .ok_or_else(|| "MINIMAX_QUOTA: model_remains 为空".to_string())?;

    let mut windows = Vec::new();
    if let Some(v) = number(entry.get("current_interval_remaining_percent")) {
        windows.push(QuotaWindow {
            label: "5 小时额度".into(),
            remaining_percent: clamp_percent(v),
        });
    }
    if let Some(v) = number(entry.get("current_weekly_remaining_percent")) {
        windows.push(QuotaWindow {
            label: "本周额度".into(),
            remaining_percent: clamp_percent(v),
        });
    }
    if windows.is_empty() {
        return Err("MINIMAX_QUOTA: 响应没有额度字段".into());
    }
    let remaining = windows
        .iter()
        .map(|w| w.remaining_percent)
        .fold(100.0_f64, f64::min);
    Ok((remaining, windows))
}

/// LiteLLM `/v1/key/quota` response → (remaining %, one labeled window).
pub fn parse_litellm(body: &Value) -> Result<(f64, Vec<QuotaWindow>), String> {
    let usage = number(body.get("usagePercent"))
        .ok_or_else(|| "LITELLM_QUOTA: 响应缺少 usagePercent".to_string())?;
    let remaining = clamp_percent(100.0 - usage);
    let label = match body
        .get("resetCycle")
        .and_then(|v| v.as_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("daily") => "今日额度",
        Some("weekly") => "本周额度",
        Some("monthly") => "本月额度",
        _ => "当前额度",
    };
    Ok((
        remaining,
        vec![QuotaWindow {
            label: label.into(),
            remaining_percent: remaining,
        }],
    ))
}

fn is_minimax(base_url: &str) -> Option<String> {
    let url = reqwest::Url::parse(base_url).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if host.contains("minimax") {
        Some(url.origin().ascii_serialization())
    } else {
        None
    }
}

fn litellm_quota_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    let root = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    format!("{root}/v1/key/quota")
}

async fn get_json(client: &reqwest::Client, url: &str, api_key: &str) -> Result<Value, String> {
    let response = client
        .get(url)
        .header("Authorization", format!("Bearer {api_key}"))
        .send()
        .await
        .map_err(|e| format!("QUOTA_HTTP: {e}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("QUOTA_HTTP: {e}"))?;
    if !status.is_success() {
        let snippet: String = text.chars().take(200).collect();
        return Err(format!("QUOTA_HTTP: {} {}", status.as_u16(), snippet));
    }
    serde_json::from_str(&text).map_err(|e| format!("QUOTA_PARSE: {e}"))
}

/// Fetches one provider's remaining quota from its gateway.
pub async fn fetch(provider: &ProviderEntry) -> Result<ProviderQuota, String> {
    let name = if provider.name.trim().is_empty() {
        provider.id.clone()
    } else {
        provider.name.clone()
    };
    let api_key = provider.api_key.trim();
    if api_key.is_empty() {
        return Err(format!("NO_API_KEY: 供应商 {name} 没有填写 API Key"));
    }
    let base_url = provider.base_url.trim();
    if base_url.is_empty() {
        return Err(format!("QUOTA_UNSUPPORTED: 供应商 {name} 没有配置接口地址"));
    }
    let client = reqwest::Client::builder()
        .timeout(QUOTA_TIMEOUT)
        .build()
        .map_err(|e| format!("QUOTA_HTTP: {e}"))?;

    let (url, minimax) = match is_minimax(base_url) {
        Some(origin) => (format!("{origin}/v1/coding_plan/remains"), true),
        None => (litellm_quota_url(base_url), false),
    };
    let body = get_json(&client, &url, api_key)
        .await
        .map_err(|e| format!("{e} ({url})"))?;
    let (remaining, windows) = if minimax {
        parse_minimax(&body)?
    } else {
        parse_litellm(&body)?
    };
    Ok(ProviderQuota {
        provider_id: provider.id.clone(),
        provider_name: name,
        remaining_percent: remaining,
        windows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn minimax_prefers_general_and_takes_the_limiting_window() {
        let body = json!({
            "base_resp": { "status_code": 0, "status_msg": "success" },
            "model_remains": [
                { "model_name": "video", "current_interval_remaining_percent": 5, "current_weekly_remaining_percent": 5 },
                { "model_name": "general", "current_interval_remaining_percent": 80, "current_weekly_remaining_percent": 62.5 }
            ]
        });
        let (remaining, windows) = parse_minimax(&body).expect("parse");
        assert_eq!(remaining, 62.5);
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].label, "5 小时额度");
        assert_eq!(windows[1].remaining_percent, 62.5);
    }

    #[test]
    fn minimax_reports_the_api_error() {
        let body = json!({ "base_resp": { "status_code": 1004, "status_msg": "login fail" } });
        let err = parse_minimax(&body).expect_err("error");
        assert!(err.contains("login fail"));
    }

    #[test]
    fn litellm_turns_usage_into_remaining_percent() {
        let body = json!({
            "usagePercent": 3.6,
            "nextResetTime": "2026-12-18T16:00:00+00:00",
            "resetCycle": "daily"
        });
        let (remaining, windows) = parse_litellm(&body).expect("parse");
        assert!((remaining - 96.4).abs() < 1e-9);
        assert_eq!(
            windows,
            vec![QuotaWindow {
                label: "今日额度".into(),
                remaining_percent: remaining
            }]
        );
    }

    #[test]
    fn serializes_camel_case_for_the_frontend() {
        let quota = ProviderQuota {
            provider_id: "p2".into(),
            provider_name: "MiniMax".into(),
            remaining_percent: 62.5,
            windows: vec![QuotaWindow {
                label: "本周额度".into(),
                remaining_percent: 62.5,
            }],
        };
        let json = serde_json::to_value(quota).expect("json");
        assert_eq!(json["providerId"], "p2");
        assert_eq!(json["providerName"], "MiniMax");
        assert_eq!(json["remainingPercent"], 62.5);
        assert_eq!(json["windows"][0]["remainingPercent"], 62.5);
    }

    #[test]
    fn minimax_url_uses_the_origin_and_litellm_keeps_the_mount_path() {
        assert_eq!(
            is_minimax("https://api.minimaxi.com/anthropic"),
            Some("https://api.minimaxi.com".into())
        );
        assert_eq!(
            litellm_quota_url("https://anapi-uat.annto.com/api-sse-anthropic/"),
            "https://anapi-uat.annto.com/api-sse-anthropic/v1/key/quota"
        );
        assert_eq!(
            litellm_quota_url("https://example.com/v1"),
            "https://example.com/v1/key/quota"
        );
    }
}
