//! The provider → model → thinking-level catalog.
//!
//! `agent.json` used to describe exactly one model (protocol, base URL, key,
//! context window). A user now configures several suppliers, each with several
//! models, and each model declares its own thinking levels — so the catalog is
//! one list of providers and every session/report resolves a
//! [`ModelSelection`] through it.
//!
//! A thinking level is a name plus an RFC 7396 merge patch applied to the
//! request body (`{"thinking": {"type": "enabled", "budget_tokens": 8192}}`).
//! The patches are hand-written and editable in the settings page; a new model
//! starts with the mapping that used to be guessed from the model name and the
//! gateway host ([`default_levels`]). Keeping the mapping in data instead of
//! code means a gateway whose reasoning field differs needs no Rust change.
//!
//! This module is pure: no IO, no session state. `AgentConfig` owns the file
//! and calls [`normalize`] / [`resolve`]; `Provider` turns a [`ResolvedModel`]
//! into requests.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// The level every model gets when it does not declare its own list, lowest
/// first. Labels are the frontend's business; the ids are what the wire and
/// the records carry.
pub const LEVEL_OFF: &str = "off";

fn default_context_window() -> u64 {
    128_000
}

fn default_max_tokens() -> u32 {
    8_192
}

/// One thinking level: its id and the merge patch it applies to the request.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "snake_case")]
pub struct ThinkingLevel {
    pub id: String,
    /// An RFC 7396 object; `null` values delete the field. A malformed value
    /// (anything but an object) normalizes to `{}` — an empty patch is the
    /// honest reading of "no mapping".
    pub patch: Value,
}

impl Default for ThinkingLevel {
    fn default() -> Self {
        ThinkingLevel {
            id: String::new(),
            patch: json!({}),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "snake_case")]
pub struct ModelEntry {
    /// The wire model id (`deepseek-chat`, `claude-sonnet-5`) and the stable
    /// key a selection refers to.
    pub id: String,
    /// Display name; falls back to `id`.
    pub name: String,
    /// Context window in tokens: the occupancy display and auto-compact.
    pub context_window: u64,
    /// Output ceiling of one reply (the request's `max_tokens`).
    pub max_tokens: u32,
    /// Accepts images (the panel shows a 「视觉」 tag).
    pub vision: bool,
    /// Ordered lowest → highest.
    pub thinking: Vec<ThinkingLevel>,
    /// The level a new session picks; falls back to the highest.
    pub default_thinking: String,
}

impl Default for ModelEntry {
    fn default() -> Self {
        ModelEntry {
            id: String::new(),
            name: String::new(),
            context_window: default_context_window(),
            max_tokens: default_max_tokens(),
            vision: false,
            thinking: Vec::new(),
            default_thinking: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "snake_case")]
pub struct ProviderEntry {
    pub id: String,
    pub name: String,
    /// `anthropic` | `openai` (the two protocols the provider module speaks).
    pub protocol: String,
    /// Empty = the protocol's official endpoint.
    pub base_url: String,
    pub api_key: String,
    pub models: Vec<ModelEntry>,
}

impl Default for ProviderEntry {
    fn default() -> Self {
        ProviderEntry {
            id: String::new(),
            name: String::new(),
            protocol: "anthropic".into(),
            base_url: String::new(),
            api_key: String::new(),
            models: Vec::new(),
        }
    }
}

/// What a session (or a subagent) runs on. Provider and model are ids, not
/// copies: the catalog stays the single source of keys and URLs.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "snake_case")]
pub struct ModelSelection {
    pub provider_id: String,
    pub model_id: String,
    /// A level id; empty normalizes to the model's default level.
    pub thinking: String,
}

/// Which models subagents run on. `default` = the global choice, an entry in
/// `by_definition` overrides it per agent definition. Absent = inherit the
/// parent session (Claude Code's default).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "snake_case")]
pub struct SubagentModels {
    pub default: Option<ModelSelection>,
    pub by_definition: BTreeMap<String, ModelSelection>,
}

/// A selection resolved against the catalog: everything a request needs.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedModel {
    pub provider_id: String,
    pub provider_name: String,
    pub model_id: String,
    pub model_name: String,
    pub protocol: String,
    pub base_url: String,
    pub api_key: String,
    /// The wire model id (the request's `model`).
    pub model: String,
    pub max_tokens: u32,
    pub context_window: u64,
    pub vision: bool,
    pub thinking_level: String,
    /// The patch of `thinking_level` (an object).
    pub patch: Value,
    /// The patch of the model's `off` level, `{}` when it declares none. A
    /// request with the reasoning channel switched off applies this (the
    /// gateway-specific "disabled" field).
    pub off_patch: Value,
}

impl ResolvedModel {
    /// The catalog selection this resolution came from (what a session stores
    /// and what a restore resolves again).
    pub fn selection(&self) -> ModelSelection {
        ModelSelection {
            provider_id: self.provider_id.clone(),
            model_id: self.model_id.clone(),
            thinking: self.thinking_level.clone(),
        }
    }

    /// The snapshot the panel and the session record carry.
    pub fn snapshot(&self) -> SessionModelConfig {
        SessionModelConfig {
            provider: self.protocol.clone(),
            model: self.model.clone(),
            base_url: self.base_url.clone(),
            max_tokens: self.max_tokens,
            context_window: self.context_window,
            thinking: self.thinking_level.clone(),
            provider_id: self.provider_id.clone(),
            model_id: self.model_id.clone(),
        }
    }
}

/// The session-level model snapshot (the first line of the session record and
/// the `model` field of `agent_start_session`).
///
/// `provider`/`model`/`base_url` keep their pre-catalog meaning so records
/// written by an older build still restore; `thinking`/`provider_id`/
/// `model_id` are what a restore resolves against the catalog.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SessionModelConfig {
    pub provider: String,
    pub model: String,
    pub base_url: String,
    pub max_tokens: u32,
    pub context_window: u64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub thinking: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub provider_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub model_id: String,
}

/// The seeded thinking levels of a model: the mapping this app used to guess
/// from the protocol, the model name and the gateway host.
pub fn default_levels(
    protocol: &str,
    model: &str,
    base_url: &str,
    max_tokens: u32,
) -> Vec<ThinkingLevel> {
    let model_l = model.to_ascii_lowercase();
    let base_l = base_url.to_ascii_lowercase();
    let level = |id: &str, patch: Value| ThinkingLevel {
        id: id.to_string(),
        patch,
    };
    // The old anthropic budget: half the reply ceiling, clamped. The ladder
    // keeps `high` exactly there so a migrated config sends what it sent.
    //
    // Every budget stays below `max_tokens`: Anthropic rejects a request whose
    // `thinking.budget_tokens` is not smaller than its `max_tokens` (400), and
    // the request body carries the model's `max_tokens` verbatim.
    let ceiling = u64::from(max_tokens.saturating_sub(1).max(1));
    let budget = |desired: u64| desired.max(1024).min(ceiling).max(1);
    let high = budget(((max_tokens.max(1024) as f64 / 2.0) as u64).clamp(1024, 16384));
    if protocol == "anthropic" {
        return vec![
            // Anthropic has no "disabled" value worth sending: omitting the
            // field is the off switch, so the patch deletes it.
            level(LEVEL_OFF, json!({"thinking": null})),
            level(
                "low",
                json!({"thinking": {"type": "enabled", "budget_tokens": budget(high / 4)}}),
            ),
            level(
                "medium",
                json!({"thinking": {"type": "enabled", "budget_tokens": budget(high / 2)}}),
            ),
            level(
                "high",
                json!({"thinking": {"type": "enabled", "budget_tokens": high}}),
            ),
            level(
                "max",
                json!({"thinking": {"type": "enabled", "budget_tokens": budget(high * 2)}}),
            ),
        ];
    }
    // OpenAI-compatible surfaces disagree on the field name; identify the
    // gateway the way the provider used to.
    if model_l.contains("glm") || base_l.contains("bigmodel") || base_l.contains("zhipu") {
        return bool_levels("thinking", true);
    }
    if model_l.contains("qwen") || base_l.contains("dashscope") {
        return bool_levels("enable_thinking", false);
    }
    if base_l.contains("ollama") || model_l.starts_with("ollama/") {
        return bool_levels("think", false);
    }
    if model_l.contains("deepseek") {
        return bool_levels("thinking", true);
    }
    // A plain OpenAI surface takes `reasoning_effort`; every other compatible
    // gateway gets no field at all until the user maps one (the model's own
    // default governs).
    let effort = |id: &str, value: &str| level(id, json!({"reasoning_effort": value}));
    if model_l.starts_with("gpt")
        || model_l.starts_with("o1")
        || model_l.starts_with("o3")
        || model_l.starts_with("o4")
    {
        return vec![
            level(LEVEL_OFF, json!({})),
            effort("low", "low"),
            effort("medium", "medium"),
            effort("high", "high"),
            effort("max", "high"),
        ];
    }
    vec![
        level(LEVEL_OFF, json!({})),
        level("low", json!({})),
        level("medium", json!({})),
        level("high", json!({})),
        level("max", json!({})),
    ]
}

/// Levels whose wire field is one boolean/enum `field` (the GLM / Qwen /
/// Ollama / DeepSeek shapes).
fn bool_levels(field: &str, enabled_is_object: bool) -> Vec<ThinkingLevel> {
    let enabled = if enabled_is_object {
        json!({ "type": "enabled" })
    } else {
        json!(true)
    };
    let disabled = if enabled_is_object {
        json!({ "type": "disabled" })
    } else {
        json!(false)
    };
    let build = |id: &str, value: Value| {
        let mut map = serde_json::Map::new();
        map.insert(field.to_string(), value);
        ThinkingLevel {
            id: id.to_string(),
            patch: Value::Object(map),
        }
    };
    let mut out = vec![build(LEVEL_OFF, disabled)];
    for id in ["low", "medium", "high", "max"] {
        out.push(build(id, enabled.clone()));
    }
    out
}

mod normalize;
mod patch;
#[cfg(test)]
mod tests;

pub use normalize::*;
pub use patch::*;
