//! The live skill inventory: a registry that re-scans its roots as the disk
//! changes, the per-session record of what the model has already been told,
//! and the watcher that keeps the two in step.

use super::home::{self, AgentMode};
use super::{roots_for, SkillInfo, SkillRegistry, SkillRoot};
use notify::{RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

/// A session's live skill inventory: the scanner result plus the generation
/// that produced it, behind one lock so a reader can never pair a snapshot
/// with the wrong generation.
pub struct SkillCatalog {
    roots: Vec<SkillRoot>,
    disabled: Vec<String>,
    state: RwLock<CatalogState>,
}

struct CatalogState {
    generation: u64,
    registry: Arc<SkillRegistry>,
}

impl SkillCatalog {
    /// The inventory as it is on disk at session start.
    pub fn load(
        mode: AgentMode,
        root: &Path,
        workdir: Option<&Path>,
        extra: &[String],
        disabled: &[String],
    ) -> Arc<Self> {
        Self::new(roots_for(mode, root, workdir, extra), disabled)
    }

    fn new(roots: Vec<SkillRoot>, disabled: &[String]) -> Arc<Self> {
        let registry = Arc::new(SkillRegistry::scan(&roots, disabled));
        Arc::new(Self {
            roots,
            disabled: disabled.to_vec(),
            state: RwLock::new(CatalogState {
                generation: 1,
                registry,
            }),
        })
    }

    /// A catalog over an explicit inventory: tests and commands that already
    /// hold a scanned registry (no roots to watch).
    pub fn from_registry(registry: SkillRegistry) -> Arc<Self> {
        Arc::new(Self {
            roots: Vec::new(),
            disabled: Vec::new(),
            state: RwLock::new(CatalogState {
                generation: 1,
                registry: Arc::new(registry),
            }),
        })
    }

    /// The inventory and the generation it belongs to, read atomically.
    pub fn snapshot(&self) -> (u64, Arc<SkillRegistry>) {
        match self.state.read() {
            Ok(state) => (state.generation, state.registry.clone()),
            Err(e) => {
                let state = e.into_inner();
                (state.generation, state.registry.clone())
            }
        }
    }

    /// Rescans the roots and adopts a changed inventory. Returns true when the
    /// generation moved; an unchanged scan costs no announcement.
    pub fn refresh(&self) -> bool {
        let next = Arc::new(SkillRegistry::scan(&self.roots, &self.disabled));
        let mut state = match self.state.write() {
            Ok(state) => state,
            Err(e) => e.into_inner(),
        };
        if state.registry.signature() == next.signature() {
            return false;
        }
        state.generation += 1;
        state.registry = next;
        true
    }

    /// The roots the watcher covers.
    fn watch_roots(&self) -> Vec<PathBuf> {
        self.roots
            .iter()
            .filter(|root| root.source != "builtin")
            .map(|root| root.path.clone())
            .collect()
    }
}

/// One catalog per root set for the life of the process, with its watcher.
///
/// Sessions are not removed from the app's registry, and study mode opens one
/// per material; a watcher per session would multiply threads and FSEvents
/// registrations for conversations that read the same roots anyway. The key is
/// the roots plus the disabled list, so a different mode, project or settings
/// state is a different catalog; the number of keys is bounded by the modes,
/// the projects opened and the settings actually used.
pub fn shared_catalog(
    mode: AgentMode,
    root: &Path,
    workdir: Option<&Path>,
    extra: &[String],
    disabled: &[String],
    on_change: Option<SkillChangeHook>,
) -> Arc<SkillCatalog> {
    static SHARED: std::sync::OnceLock<
        std::sync::Mutex<HashMap<String, (Arc<SkillCatalog>, Option<SkillWatch>)>>,
    > = std::sync::OnceLock::new();
    let roots = roots_for(mode, root, workdir, extra);
    let mut key = String::new();
    for root in &roots {
        key.push_str(&root.path.to_string_lossy());
        key.push('\u{1f}');
    }
    key.push('\u{1e}');
    for name in disabled {
        key.push_str(name);
        key.push('\u{1f}');
    }
    let shared = SHARED.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut map = match shared.lock() {
        Ok(map) => map,
        Err(e) => e.into_inner(),
    };
    if let Some((catalog, _)) = map.get(&key) {
        return catalog.clone();
    }
    let catalog = SkillCatalog::new(roots, disabled);
    let watch = SkillWatch::start(catalog.clone(), on_change);
    map.insert(key, (catalog.clone(), watch));
    catalog
}

/// What the model has already been told about skills in this session: the
/// opening listing plus every announced delta. Keyed by name, valued by
/// fingerprint, so an edited description or a moved directory counts as new.
#[derive(Default)]
pub struct SeenSkills {
    generation: u64,
    fingerprints: HashMap<String, String>,
}

impl SeenSkills {
    /// Records the inventory the opening context listed.
    pub fn reset(&mut self, generation: u64, registry: &SkillRegistry) {
        self.generation = generation;
        self.fingerprints = registry
            .skills
            .iter()
            .filter(|skill| skill.model_visible())
            .map(|skill| (skill.name.clone(), skill.fingerprint()))
            .collect();
    }

    /// The model-visible skills added or updated since the last call. A
    /// removed skill is forgotten, so re-adding it is announced again;
    /// deletions themselves are never announced — calling one fails.
    pub fn take_delta(&mut self, generation: u64, registry: &SkillRegistry) -> Vec<SkillInfo> {
        if generation == self.generation {
            return Vec::new();
        }
        let live: HashSet<&str> = registry
            .skills
            .iter()
            .filter(|skill| skill.model_visible())
            .map(|skill| skill.name.as_str())
            .collect();
        self.fingerprints
            .retain(|name, _| live.contains(name.as_str()));
        let mut added = Vec::new();
        for skill in registry.skills.iter().filter(|skill| skill.model_visible()) {
            let fingerprint = skill.fingerprint();
            if self.fingerprints.get(&skill.name) != Some(&fingerprint) {
                self.fingerprints.insert(skill.name.clone(), fingerprint);
                added.push(skill.clone());
            }
        }
        self.generation = generation;
        added
    }
}

/// Watches the catalog's roots and refreshes the inventory once the event
/// stream goes quiet. Dropping it stops the thread; a watch that cannot be
/// established leaves the session on the inventory it already has.
pub struct SkillWatch {
    stop: Arc<AtomicBool>,
}

/// Told once per adopted refresh, so the UI can re-read the inventory.
pub type SkillChangeHook = Arc<dyn Fn() + Send + Sync>;

impl SkillWatch {
    pub fn start(catalog: Arc<SkillCatalog>, on_change: Option<SkillChangeHook>) -> Option<Self> {
        let roots = catalog.watch_roots();
        if roots.is_empty() {
            return None;
        }
        let (tx, rx) = std::sync::mpsc::channel::<notify::Result<notify::Event>>();
        let watcher = notify::recommended_watcher(tx).ok()?;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        std::thread::spawn(move || {
            let mut watcher = watcher;
            let mut watched = HashMap::new();
            // A root that does not exist yet is covered by its nearest
            // existing ancestor; `rearm` moves the watch onto the root once
            // it appears.
            rearm(&mut watcher, &roots, &mut watched);
            let mut pending = false;
            loop {
                if stop_thread.load(Ordering::Relaxed) {
                    return;
                }
                match rx.recv_timeout(std::time::Duration::from_millis(300)) {
                    // Any event is a candidate; the signature comparison in
                    // `refresh` is what rejects a `.DS_Store` write.
                    Ok(Ok(_)) => pending = true,
                    Ok(Err(e)) => eprintln!("[bnote] skill watch error: {e}"),
                    Err(_quiet) => {
                        if pending {
                            pending = false;
                            if catalog.refresh() {
                                if let Some(hook) = &on_change {
                                    hook();
                                }
                            }
                            rearm(&mut watcher, &roots, &mut watched);
                        }
                    }
                }
            }
        });
        Some(Self { stop })
    }
}

impl Drop for SkillWatch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// Points one watch at every root: the root itself (recursive) when it exists,
/// else the nearest existing ancestor (non-recursive) so its creation is seen.
fn rearm(
    watcher: &mut notify::RecommendedWatcher,
    roots: &[PathBuf],
    watched: &mut HashMap<PathBuf, PathBuf>,
) {
    for root in roots {
        let target = if root.is_dir() {
            root.clone()
        } else {
            match nearest_existing(root) {
                Some(dir) => dir,
                None => continue,
            }
        };
        if watched.get(root) == Some(&target) {
            continue;
        }
        let mode = if target == *root {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        if let Some(previous) = watched.insert(root.clone(), target.clone()) {
            let _ = watcher.unwatch(&previous);
        }
        if let Err(e) = watcher.watch(&target, mode) {
            eprintln!("[bnote] skill watch failed for {}: {e}", target.display());
            watched.remove(root);
        }
    }
}

/// The first existing directory on the way up, never above `$HOME`: watching
/// `/` would report every path on the machine.
fn nearest_existing(path: &Path) -> Option<PathBuf> {
    let home = home::user_home();
    for dir in path.ancestors() {
        if dir.is_dir() {
            return Some(dir.to_path_buf());
        }
        if dir == home {
            break;
        }
    }
    None
}
