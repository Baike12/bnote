//! SKILL.md discovery: scans the skill directories of a mode for `SKILL.md`
//! files with YAML frontmatter (name, description). The `skill` tool loads the
//! full content.
//!
//! The roots depend on the mode, and each entry remembers where it came from:
//!
//!   coding    `<mode root>/skills` (vault), `.agents/skills` of every level
//!             from the code project up to the git root, nearest first
//!             (project), `~/.agents/skills` (home), plus `skillDirs`
//!   creative  `<mode root>/skills` only (a creative agent must not inherit the
//!             coding agent's skills)
//!   study     none (no tools)

use super::home::{self, AgentMode};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub name: String,
    pub description: String,
    pub path: String,
    /// `vault` | `project` | `home` | `custom`
    pub source: String,
    /// The scanned root this skill belongs to.
    pub root: String,
    /// Frontmatter `user-invocable` (default true): may the user pick it in the
    /// `/` menu. A skill with `false` is model-only, as in CC and Zed.
    pub user_invocable: bool,
    /// Frontmatter `disable-model-invocation` (default false): hidden from the
    /// model's catalog and refused by the `Skill` tool. `/name` still works —
    /// the client expands the body itself, as CC does.
    pub disable_model_invocation: bool,
}

pub struct SkillRegistry {
    pub skills: Vec<SkillInfo>,
}

/// One scanned root and its `source` label.
#[derive(Debug, Clone)]
pub struct SkillRoot {
    pub path: PathBuf,
    pub source: &'static str,
}

/// The roots a mode scans, in precedence order (the first definition of a name
/// wins). Kept public so the settings page can list a source that is empty.
pub fn roots_for(
    mode: AgentMode,
    root: &Path,
    workdir: Option<&Path>,
    extra: &[String],
) -> Vec<SkillRoot> {
    match mode {
        AgentMode::Coding => {
            let mut roots = vec![SkillRoot {
                path: home::mode_skills_dir(root),
                source: "vault",
            }];
            let home_skills = home::shared_agents_skills();
            if let Some(project) = workdir {
                // Every level from the project up to the git root, nearest
                // first: a repository that keeps shared skills at its root
                // still serves a code project opened in a subdirectory. Ancestors
                // without the directory are skipped so the settings page lists
                // real sources only; the project's own root is always listed.
                for dir in home::project_ancestors(project) {
                    let path = dir.join(".agents").join("skills");
                    if path == home_skills {
                        continue; // already the `home` root below
                    }
                    if dir != *project && !path.is_dir() {
                        continue;
                    }
                    roots.push(SkillRoot {
                        path,
                        source: "project",
                    });
                }
            }
            roots.push(SkillRoot {
                path: home_skills,
                source: "home",
            });
            roots.extend(extra.iter().map(|dir| SkillRoot {
                path: PathBuf::from(dir),
                source: "custom",
            }));
            roots
        }
        AgentMode::Creative => vec![SkillRoot {
            path: home::mode_skills_dir(root),
            source: "vault",
        }],
        // The invest agent reads the mode's own skills plus the **per-scope**
        // skill directories the session is scoped to (the caller passes them
        // via `extra`, e.g. `~/.bnote/invest/skills/stock/600519`). The scope
        // isolation is the caller's job: it only ever passes the scope of the
        // instrument currently on screen, and no other mode's roots contain
        // `~/.bnote/invest/skills/`, so a coding / creative / study session can
        // never see another scope's skills.
        AgentMode::Invest => {
            let mut roots = vec![SkillRoot {
                path: home::mode_skills_dir(root),
                source: "vault",
            }];
            roots.extend(extra.iter().map(|dir| SkillRoot {
                path: PathBuf::from(dir),
                source: "custom",
            }));
            roots
        }
        AgentMode::Study => Vec::new(),
    }
}

impl SkillRegistry {
    /// Scans the mode's roots. Each direct subdirectory may hold a `SKILL.md`.
    /// A duplicated name keeps the first (highest-precedence) definition; a
    /// name listed in `disabled` is skipped.
    pub fn discover(
        mode: AgentMode,
        root: &Path,
        workdir: Option<&Path>,
        extra: &[String],
        disabled: &[String],
    ) -> SkillRegistry {
        let mut skills: Vec<SkillInfo> = Vec::new();
        for root in roots_for(mode, root, workdir, extra) {
            let Ok(rd) = std::fs::read_dir(&root.path) else {
                continue;
            };
            for entry in rd.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let skill_md = path.join("SKILL.md");
                let Ok(content) = std::fs::read_to_string(&skill_md) else {
                    continue;
                };
                let (block, _) = split_frontmatter(&content);
                let front = parse_frontmatter(block);
                let name = front.name.unwrap_or_else(|| {
                    path.file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default()
                });
                if disabled.iter().any(|d| d == &name) {
                    continue;
                }
                if skills.iter().any(|s| s.name == name) {
                    continue;
                }
                skills.push(SkillInfo {
                    name,
                    description: front.description.unwrap_or_default(),
                    path: skill_md.to_string_lossy().to_string(),
                    source: root.source.to_string(),
                    root: root.path.to_string_lossy().to_string(),
                    user_invocable: front.user_invocable.unwrap_or(true),
                    disable_model_invocation: front.disable_model_invocation.unwrap_or(false),
                });
            }
        }
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        SkillRegistry { skills }
    }

    /// The skill as the reader (the model, or the client for a skill the model
    /// must not load) receives it: its identity, the directory its relative
    /// paths resolve against, its body with `args` substituted, and the
    /// sibling files it may read. `None` when the name is unknown or unreadable.
    pub fn load(&self, name: &str, args: &str) -> Option<String> {
        let info = self.skills.iter().find(|s| s.name == name)?;
        let content = std::fs::read_to_string(&info.path).ok()?;
        // The frontmatter is the registry's input, not the reader's: only the
        // body is instructions.
        let (_, body) = split_frontmatter(&content);
        let dir = Path::new(&info.path).parent();
        let mut out = format!(
            "# Skill: {}\n\nBase directory for this skill: {}\nRelative paths in this skill resolve against that directory.\n\n{}",
            info.name,
            dir.map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
            substitute_args(body.trim(), args)
        );
        // mention sibling files so the model can read_file them
        if let Some(dir) = dir {
            if let Ok(rd) = std::fs::read_dir(dir) {
                let mut files = Vec::new();
                for e in rd.flatten() {
                    if e.file_name().to_string_lossy() != "SKILL.md" {
                        files.push(e.file_name().to_string_lossy().to_string());
                    }
                }
                if !files.is_empty() {
                    out.push_str(&format!(
                        "\nSupporting files in this skill directory: {}\n",
                        files.join(", ")
                    ));
                }
            }
        }
        Some(out)
    }

    /// The same body, gated for the `Skill` tool: a skill with
    /// `disable-model-invocation` is the user's to invoke, never the model's.
    pub fn model_load(&self, name: &str, args: &str) -> Result<String, String> {
        let info = self
            .skills
            .iter()
            .find(|s| s.name == name)
            .ok_or_else(|| format!("unknown skill: {}", name))?;
        if info.disable_model_invocation {
            return Err(format!(
                "skill '{}' has disable-model-invocation set; only the user can invoke it",
                name
            ));
        }
        self.load(name, args)
            .ok_or_else(|| format!("skill '{}' could not be read", name))
    }
}

/// The skill body's `$ARGUMENTS` / `$1`–`$9` substitution (CC's
/// `argumentSubstitution`): with no placeholder at all the arguments are
/// appended, so an author opts in by writing one.
fn substitute_args(body: &str, args: &str) -> String {
    let positional: Vec<&str> = args.split_whitespace().collect();
    let mut used = false;
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        let tail = &rest[at + 1..];
        if let Some(after) = tail.strip_prefix("ARGUMENTS") {
            used = true;
            out.push_str(args);
            rest = after;
            continue;
        }
        if let Some(digit) = tail.chars().next().filter(|c| ('1'..='9').contains(c)) {
            used = true;
            let index = digit as usize - '1' as usize;
            out.push_str(positional.get(index).copied().unwrap_or(""));
            rest = &tail[digit.len_utf8()..];
            continue;
        }
        out.push('$');
        rest = tail;
    }
    out.push_str(rest);
    if !used && !args.trim().is_empty() {
        out.push_str("\n\nARGUMENTS: ");
        out.push_str(args);
    }
    out
}

/// Where a `SKILL.md`'s frontmatter ends: the fenced block (fences included)
/// and the body after it. A file without a leading fence is all body.
fn split_frontmatter(content: &str) -> (&str, &str) {
    let mut lines = content.split_inclusive('\n');
    let Some(first) = lines.next() else {
        return ("", content);
    };
    if first.trim_end_matches(['\r', '\n']).trim() != "---" {
        return ("", content);
    }
    let mut offset = first.len();
    for line in lines {
        let end = offset + line.len();
        if line.trim_end_matches(['\r', '\n']).trim() == "---" {
            return (&content[..end], &content[end..]);
        }
        offset = end;
    }
    ("", content)
}

/// The frontmatter fields the registry cares about. `None` keeps the default
/// (`user-invocable` true, `disable-model-invocation` false), as in CC/Zed.
#[derive(Debug, Default)]
struct Frontmatter {
    name: Option<String>,
    description: Option<String>,
    user_invocable: Option<bool>,
    disable_model_invocation: Option<bool>,
}

fn parse_frontmatter(block: &str) -> Frontmatter {
    let mut front = Frontmatter::default();
    for line in block.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim() == "---" {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim().trim_matches('"').trim_matches('\'');
        match key.trim() {
            "name" => front.name = Some(value.to_string()),
            "description" => front.description = Some(value.to_string()),
            "user-invocable" => front.user_invocable = parse_bool(value),
            "disable-model-invocation" => front.disable_model_invocation = parse_bool(value),
            _ => {}
        }
    }
    front
}

fn parse_bool(value: &str) -> Option<bool> {
    match value {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "bnote-skills-{}-{}-{}",
            tag,
            std::process::id(),
            unique
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn skill(root: &Path, name: &str, description: &str) {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {description}\n---\n\nbody\n"),
        )
        .unwrap();
    }

    #[test]
    fn coding_scans_vault_then_project_then_home_with_sources() {
        let vault_root = temp("vault");
        let project = temp("project");
        skill(
            &home::mode_skills_dir(&vault_root),
            "shared",
            "from the vault",
        );
        skill(&project.join(".agents/skills"), "local", "from the project");
        let registry =
            SkillRegistry::discover(AgentMode::Coding, &vault_root, Some(&project), &[], &[]);
        let by_name = |name: &str| {
            registry
                .skills
                .iter()
                .find(|s| s.name == name)
                .unwrap_or_else(|| panic!("missing {name}"))
        };
        assert_eq!(by_name("shared").source, "vault");
        assert_eq!(by_name("local").source, "project");
    }

    #[test]
    fn a_higher_precedence_skill_wins_and_disabled_names_are_hidden() {
        let vault_root = temp("precedence");
        let project = temp("precedence-project");
        skill(&home::mode_skills_dir(&vault_root), "dup", "vault copy");
        skill(&project.join(".agents/skills"), "dup", "project copy");
        skill(&project.join(".agents/skills"), "hidden", "hidden one");
        let registry = SkillRegistry::discover(
            AgentMode::Coding,
            &vault_root,
            Some(&project),
            &[],
            &["hidden".to_string()],
        );
        let dup: Vec<&SkillInfo> = registry.skills.iter().filter(|s| s.name == "dup").collect();
        assert_eq!(dup.len(), 1);
        assert_eq!(dup[0].description, "vault copy");
        assert!(!registry.skills.iter().any(|s| s.name == "hidden"));
    }

    #[test]
    fn every_level_from_the_git_root_down_offers_its_agents_skills() {
        let vault_root = temp("chain-vault");
        let repo = temp("chain-repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        skill(
            &repo.join(".agents/skills"),
            "root-skill",
            "at the repo root",
        );
        let nested = repo.join("apps/web");
        std::fs::create_dir_all(&nested).unwrap();
        skill(&nested.join(".agents/skills"), "near", "nearest");
        skill(
            &nested.join(".agents/skills"),
            "root-skill",
            "shadowed copy",
        );
        let registry =
            SkillRegistry::discover(AgentMode::Coding, &vault_root, Some(&nested), &[], &[]);
        let by_name = |name: &str| {
            registry
                .skills
                .iter()
                .find(|s| s.name == name)
                .unwrap_or_else(|| panic!("missing {name}"))
        };
        assert_eq!(by_name("near").source, "project");
        assert_eq!(
            by_name("root-skill").description,
            "shadowed copy",
            "the nearest definition wins"
        );
        std::fs::remove_dir_all(&vault_root).unwrap();
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn creative_only_reads_its_own_root_and_study_reads_nothing() {
        let root = temp("creative");
        skill(&home::mode_skills_dir(&root), "mine", "creative only");
        let project = temp("creative-project");
        skill(&project.join(".agents/skills"), "borrowed", "coding only");
        let creative =
            SkillRegistry::discover(AgentMode::Creative, &root, Some(&project), &[], &[]);
        assert_eq!(creative.skills.len(), 1);
        assert_eq!(creative.skills[0].name, "mine");
        let study = SkillRegistry::discover(AgentMode::Study, &root, Some(&project), &[], &[]);
        assert!(study.skills.is_empty());
    }

    fn skill_with(root: &Path, name: &str, frontmatter: &str, body: &str) {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\n{frontmatter}---\n\n{body}\n"),
        )
        .unwrap();
    }

    #[test]
    fn frontmatter_flags_decide_who_may_load_a_skill() {
        let root = temp("flags");
        let skills = home::mode_skills_dir(&root);
        skill_with(&skills, "plain", "", "plain body");
        skill_with(
            &skills,
            "model-only",
            "user-invocable: false\n",
            "model body",
        );
        skill_with(
            &skills,
            "user-only",
            "disable-model-invocation: true\n",
            "user body",
        );
        let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
        let by_name = |name: &str| {
            registry
                .skills
                .iter()
                .find(|s| s.name == name)
                .unwrap_or_else(|| panic!("missing {name}"))
        };
        assert!(by_name("plain").user_invocable);
        assert!(!by_name("plain").disable_model_invocation);
        assert!(!by_name("model-only").user_invocable);
        assert!(by_name("user-only").user_invocable);
        assert!(by_name("user-only").disable_model_invocation);
    }

    #[test]
    fn a_loaded_skill_names_its_directory_and_takes_the_arguments() {
        let root = temp("load");
        skill_with(
            &home::mode_skills_dir(&root),
            "translate",
            "description: translate\n",
            "Target: $1\nText: $ARGUMENTS\n",
        );
        let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
        let body = registry.load("translate", "en hello world").unwrap();
        assert!(body.contains("# Skill: translate"));
        assert!(body.contains("Base directory for this skill:"));
        assert!(body.contains(
            &home::mode_skills_dir(&root)
                .join("translate")
                .display()
                .to_string()
        ));
        assert!(body.contains("Target: en\nText: en hello world"));
        assert!(
            !body.contains("name: translate"),
            "the frontmatter is not instructions"
        );
        let short = registry.load("translate", "x").unwrap();
        assert!(short.contains("Text: x"));
        assert!(
            !short.contains("ARGUMENTS: x"),
            "a used placeholder is not duplicated"
        );
    }

    #[test]
    fn arguments_without_a_placeholder_are_appended() {
        let root = temp("append");
        skill_with(
            &home::mode_skills_dir(&root),
            "summarize",
            "description: summarize\n",
            "Summarize the repository.",
        );
        let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
        let body = registry.load("summarize", "--all").unwrap();
        assert!(body.contains("Summarize the repository.\n\nARGUMENTS: --all"));
        let bare = registry.load("summarize", "").unwrap();
        assert!(!bare.contains("ARGUMENTS:"), "no arguments, no trailer");
    }

    #[test]
    fn the_model_path_refuses_a_skill_it_must_not_load() {
        let root = temp("refuse");
        let skills = home::mode_skills_dir(&root);
        skill_with(
            &skills,
            "secret",
            "disable-model-invocation: true\n",
            "body",
        );
        let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
        let error = registry.model_load("secret", "").unwrap_err();
        assert!(error.contains("disable-model-invocation"));
        assert!(
            registry.load("secret", "").is_some(),
            "the user path still reads it"
        );
        assert!(registry
            .model_load("nope", "")
            .unwrap_err()
            .contains("unknown skill"));
    }
}
