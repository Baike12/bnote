//! Path resolution inside the project and its confinement.

use super::*;

/// The content of one file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeFile {
    /// Path as the front end asked for it: relative inside the project,
    /// absolute for a file outside it (see [`resolve_target`]).
    pub path: String,
    /// LSP languageId (see [`super::lang`]); the front end picks the syntax
    /// package by it.
    pub language_id: String,
    /// The text content (empty for a binary file).
    pub content: String,
    /// Whether the file is binary (a binary file never enters the editor, it is
    /// only reported).
    pub binary: bool,
    pub size: u64,
    /// Outside the project root: opened read-only (a jump target such as a type
    /// declaration in `node_modules`). Writes keep going through
    /// [`resolve_in`], so this never widens the sandbox.
    pub external: bool,
}

/// A search hit.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchHit {
    /// Path relative to the project root.
    pub path: String,
    /// The line number of the hit (0-based).
    pub line: u32,
    /// The text of the matching line (the whole line; the front end highlights
    /// the fragment itself).
    pub text: String,
}

/// Resolves "project root + relative path" into an absolute path and guarantees
/// the result stays inside the project root.
///
/// A relative path may carry `..` or pass through a symlink pointing outside
/// the root — both have to be blocked:
/// 1. lexical normalization: removes `.` and `..` (no disk access, so it also
///    works for a file that does not exist);
/// 2. canonicalize the part that exists: resolves the symlinks;
/// 3. `starts_with(root)`: the final re-check.
///
/// When the file does not exist yet (canonicalize fails) it falls back to
/// "canonicalize the parent directory + the file name".
pub fn resolve_in(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let root_c = root
        .canonicalize()
        .map_err(|e| format!("PROJECT_INVALID: {}", e))?;
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err("PATH_INVALID: 必须是项目内的相对路径".to_string());
    }
    let normalized = normalize_lexically(&root_c.join(rel_path));
    let (base, name) = match normalized.file_name() {
        Some(n) if !normalized.exists() => (
            normalized
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| root_c.clone()),
            Some(n.to_os_string()),
        ),
        _ => (normalized.clone(), None),
    };
    let base_c = base
        .canonicalize()
        .map_err(|e| format!("PATH_INVALID: {}", e))?;
    let final_path = match name {
        Some(n) => base_c.join(n),
        None => base_c,
    };
    if !final_path.starts_with(&root_c) {
        return Err("FORBIDDEN: 路径超出项目根".to_string());
    }
    Ok(final_path)
}

/// A file the editor may read, plus where it lives.
#[derive(Debug, Clone)]
pub struct FileTarget {
    pub abs: PathBuf,
    /// Outside the project root; such a file is opened read-only.
    pub external: bool,
}

/// Resolves a file the editor may **read**: a project-relative path (the rules
/// of [`resolve_in`] apply) or an absolute path outside the project.
///
/// The absolute branch exists because a jump can land anywhere — a definition
/// in `node_modules`, a type declaration under `~/Library/Caches/typescript`.
/// Zed and VSCode open those files, so refusing them turns a working server
/// into a dead keybinding.
///
/// The sandbox stays where it is: **writes** still go through [`resolve_in`],
/// which rejects absolute paths and everything outside the root. Reads are the
/// only thing that gets wider here.
///
/// An absolute path inside the root is accepted too (it is the same file), but
/// callers that key documents by path should keep the relative form for it —
/// the front end converts jump targets before opening them (`goto.ts`).
pub fn resolve_target(root: &Path, path: &str) -> Result<FileTarget, String> {
    let as_path = Path::new(path);
    if !as_path.is_absolute() {
        return Ok(FileTarget {
            abs: resolve_in(root, path)?,
            external: false,
        });
    }
    let root_c = root
        .canonicalize()
        .map_err(|e| format!("PROJECT_INVALID: {}", e))?;
    // An external file must exist: it came from the language server, which read
    // it from disk. Canonicalizing also resolves symlinks before the prefix
    // test, so a link cannot pretend to be inside the project.
    let abs = as_path
        .canonicalize()
        .map_err(|e| format!("PATH_INVALID: {}", e))?;
    Ok(FileTarget {
        external: !abs.starts_with(&root_c),
        abs,
    })
}

/// Lexical normalization: removes `.` and `..` without touching the disk.
pub(super) fn normalize_lexically(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}
