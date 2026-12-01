//! PDF import and the material directory lifecycle.

use super::*;

/// Location of the imported PDF (both the study reader and the agent use this copy).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImportedPdf {
    pub pdf_path: String,
    /// Vault-relative path (for display; history records only store this).
    pub rel_path: String,
    pub title: String,
}

/// Only strips what cannot be written to disk (path separators and friends);
/// Chinese characters and spaces are kept (only directory names become pinyin).
pub(super) fn safe_file_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c == '\0' {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').to_string();
    if trimmed.is_empty() {
        "paper.pdf".to_string()
    } else if trimmed.chars().count() > 120 {
        trimmed.chars().take(120).collect()
    } else {
        trimmed
    }
}

pub(super) fn import_pdf_sync(
    vault: &Path,
    source: &Path,
    title_hint: Option<&str>,
) -> Result<ImportedPdf, String> {
    let _guard = MATERIAL_LOCK.lock().map_err(|e| e.to_string())?;
    if !source.is_file() {
        return Err(format!("PDF_NOT_FOUND: {}", source.display()));
    }
    let is_pdf = source
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return Err(format!("NOT_A_PDF: {}", source.display()));
    }
    let canonical = source
        .canonicalize()
        .map_err(|e| format!("PDF_NOT_FOUND: {}", e))?;
    let pdfs_root = vault.join(".bnote").join(MATERIALS_DIR).join(KIND_PDF);
    let registry_path = vault.join(".bnote").join(MATERIALS_DIR).join(REGISTRY_FILE);

    let fallback_title = canonical
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let title = title_hint
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or(fallback_title);
    let file_name = safe_file_name(
        &canonical
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "paper.pdf".into()),
    );

    // Already inside the materials directory (dragged in or opened from
    // history): use it in place, do not copy.
    if let Ok(rel) = canonical.strip_prefix(&pdfs_root) {
        let parts: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect();
        if parts.len() >= 2 {
            let dir = parts[0].clone();
            let mut registry = Registry::load(&registry_path);
            let key = format!(
                "pdf:.bnote/{}/{}/{}",
                MATERIALS_DIR,
                KIND_PDF,
                parts.join("/")
            );
            let entry = registry.materials.get(&key).cloned();
            if entry.is_none() {
                registry.materials.insert(
                    key,
                    RegistryEntry {
                        kind: KIND_PDF.to_string(),
                        dir: dir.clone(),
                        title: title.clone(),
                        file: parts[parts.len() - 1].clone(),
                    },
                );
                registry.save(&registry_path)?;
            }
            let rel_path = format!(".bnote/{}/{}/{}", MATERIALS_DIR, KIND_PDF, parts.join("/"));
            return Ok(ImportedPdf {
                pdf_path: canonical.to_string_lossy().to_string(),
                rel_path,
                title,
            });
        }
    }

    let mut registry = Registry::load(&registry_path);

    // A file with the same title and the same size was already imported: open
    // the existing copy (dragging the same file twice must not produce a second
    // copy).
    let existing = registry
        .materials
        .iter()
        .find(|(_, e)| e.kind == KIND_PDF && e.title == title && !e.file.is_empty())
        .map(|(_, e)| (e.dir.clone(), e.file.clone()));
    if let Some((dir, file)) = existing {
        let dest = pdfs_root.join(&dir).join(&file);
        let same_size = std::fs::metadata(&dest)
            .ok()
            .zip(std::fs::metadata(&canonical).ok())
            .map(|(a, b)| a.len() == b.len())
            .unwrap_or(false);
        if same_size {
            let rel_path = format!(".bnote/{}/{}/{}/{}", MATERIALS_DIR, KIND_PDF, dir, file);
            return Ok(ImportedPdf {
                pdf_path: dest.to_string_lossy().to_string(),
                rel_path,
                title,
            });
        }
    }

    // Fresh import: directory name = pinyin of the title (-2, -3 when the name
    // is taken; never overwrite another material).
    let base = pinyin_slug(&title);
    let mut candidate = base.clone();
    let mut n = 2;
    loop {
        let taken = registry
            .materials
            .values()
            .any(|e| e.kind == KIND_PDF && e.dir == candidate);
        if !taken && !pdfs_root.join(&candidate).join(&file_name).exists() {
            break;
        }
        candidate = format!("{}-{}", base, n);
        n += 1;
    }
    let dir = pdfs_root.join(&candidate);
    let dest = dir.join(&file_name);
    // The target does not exist yet: the containment check is lexical, because
    // canonicalizing an existing path resolves symlinks (/var -> /private/var),
    // which would no longer match the unresolved vault prefix.
    ensure_within(vault, &dest)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("MKDIR_FAILED: {}", e))?;
    std::fs::copy(&canonical, &dest).map_err(|e| format!("COPY_FAILED: {}", e))?;

    // Shaped like `identity()` (vault-relative path) so that opening this copy
    // later resolves to the same directory through `ensure_material_sync`.
    let key = format!(
        "pdf:.bnote/{}/{}/{}/{}",
        MATERIALS_DIR, KIND_PDF, candidate, file_name
    );
    registry.materials.insert(
        key,
        RegistryEntry {
            kind: KIND_PDF.to_string(),
            dir: candidate.clone(),
            title: title.clone(),
            file: file_name.clone(),
        },
    );
    registry.save(&registry_path)?;

    Ok(ImportedPdf {
        pdf_path: dest.to_string_lossy().to_string(),
        rel_path: format!(
            ".bnote/{}/{}/{}/{}",
            MATERIALS_DIR, KIND_PDF, candidate, file_name
        ),
        title,
    })
}

/// Files a PDF into the materials directory
/// (`.bnote/materials/pdfs/<pinyin dir>/<original file name>`).
/// Materials, sessions and annotations share one place on disk, so they survive
/// closing the app.
#[tauri::command]
pub async fn study_import_pdf(
    state: State<'_, AppState>,
    pdf_path: String,
    title: Option<String>,
) -> CmdResult<ImportedPdf> {
    let vault = require_vault(&state)?;
    let source = PathBuf::from(&pdf_path);
    tauri::async_runtime::spawn_blocking(move || import_pdf_sync(&vault, &source, title.as_deref()))
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Concurrency guard: only one material at a time may look up / modify / write
/// the registry and create directories.
static MATERIAL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(super) fn ensure_material_sync(
    vault: &Path,
    study: &StudyContent,
) -> Result<MaterialInfo, String> {
    let _guard = MATERIAL_LOCK.lock().map_err(|e| e.to_string())?;
    let kind = match study {
        StudyContent::Pdf { .. } => KIND_PDF,
        StudyContent::Url { url, .. } => {
            if is_weread(url) {
                KIND_WEREAD
            } else {
                KIND_WEB
            }
        }
    };
    let key = identity(study, vault);
    let registry_path = vault.join(".bnote").join(MATERIALS_DIR).join(REGISTRY_FILE);
    let mut registry = Registry::load(&registry_path);

    let existing = registry.materials.get(&key).cloned();
    let entry = match existing {
        Some(mut e) => {
            // The book or page title often arrives after the directory was
            // created, so backfill it into the registry (the directory name
            // never changes).
            let title = match study {
                StudyContent::Pdf { title, .. } | StudyContent::Url { title, .. } => title.clone(),
            };
            if !title.trim().is_empty() && e.title != title {
                e.title = title;
                registry.materials.insert(key.clone(), e.clone());
                registry.save(&registry_path)?;
            }
            e
        }
        None => {
            let title = match study {
                StudyContent::Pdf { title, .. } | StudyContent::Url { title, .. } => title.clone(),
            };
            let base = desired_slug(study);
            let dir = unique_dir(&registry, kind, &key, &base);
            let entry = RegistryEntry {
                kind: kind.to_string(),
                dir,
                title,
                file: String::new(),
            };
            registry.materials.insert(key.clone(), entry.clone());
            registry.save(&registry_path)?;
            entry
        }
    };

    let rel_dir = format!("{}/{}/{}", MATERIALS_DIR, entry.kind, entry.dir);
    let abs = vault.join(".bnote").join(&rel_dir);
    // Register only, never create an empty directory: write_file/append_file
    // create the parent directory when an annotation or session is first
    // actually written. Otherwise every page and book the user merely browses
    // would leave an empty folder behind.
    ensure_within(vault, &abs)?;

    Ok(MaterialInfo {
        kind: entry.kind,
        dir: entry.dir,
        rel_dir,
        title: entry.title,
    })
}

/// Resolve or create the storage directory of a material (the same identity
/// always resolves to the same directory).
#[tauri::command]
pub async fn study_material_ensure(
    state: State<'_, AppState>,
    study: StudyContent,
) -> CmdResult<MaterialInfo> {
    let vault = require_vault(&state)?;
    tauri::async_runtime::spawn_blocking(move || ensure_material_sync(&vault, &study))
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

/// Drop one material: its directory (annotations + agent session records) goes
/// to the trash and the registry entry is removed.
///
/// The registry is the backend's own model of material identity -> directory,
/// so the deletion happens here, not with a path computed by the caller: the
/// directory is only known to `index.json`, and a removed entry means the same
/// URL starts over in a fresh directory if it is opened again. Returns false
/// when the vault never recorded this material (nothing to delete).
#[tauri::command]
pub async fn study_material_delete(
    state: State<'_, AppState>,
    study: StudyContent,
) -> CmdResult<bool> {
    let vault = require_vault(&state)?;
    tauri::async_runtime::spawn_blocking(move || delete_material_sync(&vault, &study))
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

pub(super) fn delete_material_sync(vault: &Path, study: &StudyContent) -> Result<bool, String> {
    let _guard = MATERIAL_LOCK.lock().map_err(|e| e.to_string())?;
    let key = identity(study, vault);
    let registry_path = vault.join(".bnote").join(MATERIALS_DIR).join(REGISTRY_FILE);
    let mut registry = Registry::load(&registry_path);
    let Some(entry) = registry.materials.remove(&key) else {
        return Ok(false);
    };
    let abs = vault
        .join(".bnote")
        .join(MATERIALS_DIR)
        .join(&entry.kind)
        .join(&entry.dir);
    ensure_within(vault, &abs)?;
    // The directory may never have been created (a page that was only opened):
    // the registry entry is the only thing to drop then.
    if abs.exists() {
        trash::delete(&abs).map_err(|e| format!("TRASH_FAILED: {}", e))?;
    }
    registry.save(&registry_path)?;
    Ok(true)
}
