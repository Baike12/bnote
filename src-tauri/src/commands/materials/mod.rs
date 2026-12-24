//! On-disk layout for one study material: annotations and agent session
//! records live side by side.
//!
//! ```text
//! <home>/vaults/<vault key>/materials/
//!   index.json                    material identity -> dir name
//!                                 (written once, reused forever)
//!   pdfs/<slug>/annotations.json
//!   pdfs/<slug>/sessions/<session>.jsonl
//!   webpages/<slug>/...
//!   wxreads/<slug>/...
//! ```
//!
//! Directory names are generated from the material name: Chinese text goes
//! through `pinyin_pro` (word-level polyphonic handling, no tones), and every
//! non-alphanumeric character of a file name (dots included) becomes an
//! underscore; web pages use "<domain>_<first 6 chars of the last segment>".
//! Once a name is written into `index.json` it is never recomputed - a title
//! that only arrives later, a renamed title, or two materials sharing a title
//! can never split existing annotations or sessions across two directories.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use pinyin_pro::options::PinyinOutput;
use pinyin_pro::options::{NonZh, PinyinOptions, ToneType};
use pinyin_pro::pinyin;
use serde::{Deserialize, Serialize};
use tauri::State;

use super::{ensure_within, require_vault, CmdResult};
use crate::agent::tools::StudyContent;
use crate::state::AppState;

const MATERIALS_DIR: &str = "materials";
const REGISTRY_FILE: &str = "index.json";
const KIND_PDF: &str = "pdfs";
const KIND_WEB: &str = "webpages";
const KIND_WEREAD: &str = "wxreads";
/// Directory name cap: an APFS path component holds 255 bytes, and the file
/// name nested inside the directory (e.g. `annotations.json`) has to fit too.
const MAX_SLUG_CHARS: usize = 60;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MaterialInfo {
    /// `pdfs` / `webpages` / `wxreads`
    pub kind: String,
    /// Material directory name (already converted to pinyin).
    pub dir: String,
    /// Directory relative to `.bnote/`: `materials/pdfs/<dir>`.
    pub rel_dir: String,
    /// Material title (stored in the registry, for display only).
    pub title: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct RegistryEntry {
    kind: String,
    dir: String,
    #[serde(default)]
    title: String,
    /// File name of the PDF inside the material directory (empty = this material
    /// points at a PDF stored elsewhere in the vault, e.g. an old file kept in
    /// `<vault>/pdfs/` before the migration).
    #[serde(default)]
    file: String,
}

#[derive(Serialize, Deserialize, Default, Debug)]
struct Registry {
    version: u32,
    materials: BTreeMap<String, RegistryEntry>,
}

impl Registry {
    fn load(path: &Path) -> Registry {
        let Ok(raw) = std::fs::read_to_string(path) else {
            return Registry {
                version: 1,
                materials: BTreeMap::new(),
            };
        };
        serde_json::from_str(&raw).unwrap_or(Registry {
            version: 1,
            materials: BTreeMap::new(),
        })
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("WRITE_FAILED: {}", e))?;
        }
        let raw = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(path, raw).map_err(|e| format!("WRITE_FAILED: {}", e))
    }
}

/// Stable identity of a material. A PDF stored in this vault's content state
/// is identified by its state-relative path (`pdf:state/materials/...`); a
/// legacy PDF left in the vault by its vault-relative path (`pdf:pdfs/...`).
/// Web pages and WeRead books by their URL.
fn identity(study: &StudyContent, vault: &Path) -> String {
    match study {
        StudyContent::Pdf { path, .. } => {
            let p = PathBuf::from(path);
            let state = crate::agent::home::vault_state_dir(vault);
            if let Ok(rel) = p.strip_prefix(&state) {
                return format!("pdf:state/{}", rel.to_string_lossy().replace('\\', "/"));
            }
            let rel = p.strip_prefix(vault).unwrap_or(&p);
            format!("pdf:{}", rel.to_string_lossy().replace('\\', "/"))
        }
        StudyContent::Url { url, .. } => format!("url:{}", url.trim_end_matches('/')),
    }
}

/// `<home>/vaults/<key>`: this vault's content state (the materials root).
pub(super) fn state_root(vault: &Path) -> PathBuf {
    crate::agent::home::vault_state_dir(vault)
}

fn is_weread(url: &str) -> bool {
    match tauri::Url::parse(url) {
        Ok(u) => matches!(
            u.host_str(),
            Some("weread.qq.com") | Some("www.weread.qq.com")
        ),
        Err(_) => false,
    }
}

/// Filesystem-friendly slug: lower case, only `[a-z0-9_-]` kept, runs of
/// separators collapsed into one.
fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut last_sep = false;
    for ch in raw.chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
            last_sep = false;
        } else if !last_sep {
            out.push('_');
            last_sep = true;
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "material".to_string()
    } else {
        trimmed
            .chars()
            .take(MAX_SLUG_CHARS)
            .collect::<String>()
            .trim_end_matches('_')
            .to_string()
    }
}

/// Chinese -> toneless pinyin (word-level polyphonic handling); non-Chinese
/// text is kept as is, then `sanitize_slug` turns dots and the like into
/// underscores.
pub fn pinyin_slug(text: &str) -> String {
    let opts = PinyinOptions {
        tone_type: ToneType::None,
        non_zh: NonZh::Consecutive,
        ..PinyinOptions::default()
    };
    let converted = match pinyin(text.trim(), opts) {
        PinyinOutput::Str(s) => s,
        _ => text.to_string(),
    };
    sanitize_slug(&converted)
}

/// Web page directory name: domain (without www, dots and dashes turned into
/// underscores) plus the first 6 characters of the last path segment.
/// `https://x.com/thedankoe/status/2010751592346030461` -> `x_com_201075`.
pub fn url_slug(url: &str) -> String {
    let Ok(parsed) = tauri::Url::parse(url) else {
        return sanitize_slug(url);
    };
    let host = parsed.host_str().unwrap_or("").trim_start_matches("www.");
    let host = sanitize_slug(host);
    let last = parsed
        .path_segments()
        .and_then(|s| s.filter(|p| !p.is_empty()).last())
        .unwrap_or("");
    let tail: String = last.chars().take(6).collect();
    let tail = sanitize_slug(&tail);
    if tail == "material" {
        host
    } else {
        format!("{}_{}", host, tail)
    }
}

/// The stem of a local page's file name (`file:///tmp/01-hello.html` ->
/// `01-hello`); `None` for a remote URL.
pub fn local_page_stem(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }
    let path = parsed.to_file_path().ok()?;
    path.file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
}

fn desired_slug(study: &StudyContent) -> String {
    match study {
        StudyContent::Pdf { path, title } => {
            let stem = Path::new(path)
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let name = if title.trim().is_empty() {
                stem
            } else {
                title.clone()
            };
            pinyin_slug(&name)
        }
        StudyContent::Url { url, title } => {
            // A local page has no domain to name the directory after; its file
            // name is what the user recognizes.
            if let Some(stem) = local_page_stem(url) {
                return pinyin_slug(&stem);
            }
            // Only a WeRead book title identifies the material; without one
            // (shelf or store pages) fall back to the URL rule.
            if is_weread(url) && !title.trim().is_empty() && title != "微信读书" {
                pinyin_slug(title)
            } else {
                url_slug(url)
            }
        }
    }
}

/// Make the directory name unique within one kind: append `-2`, `-3`, ...
/// when another material already took the base name.
fn unique_dir(registry: &Registry, kind: &str, key: &str, base: &str) -> String {
    let taken: Vec<&str> = registry
        .materials
        .iter()
        .filter(|(k, e)| k.as_str() != key && e.kind == kind)
        .map(|(_, e)| e.dir.as_str())
        .collect();
    if !taken.contains(&base) {
        return base.to_string();
    }
    for n in 2..1000 {
        let candidate = format!("{}-{}", base, n);
        if !taken.contains(&candidate.as_str()) {
            return candidate;
        }
    }
    format!("{}-{}", base, std::process::id())
}

pub(crate) mod import;
pub(crate) mod sessions;
#[cfg(test)]
mod tests;

pub use import::{study_import_pdf, study_material_delete, study_material_ensure};
pub(crate) use sessions::{retitle_transcript, summarize_session, summarize_sessions_dir};
pub use sessions::{study_session_set_title, study_sessions_list, SessionMeta};
