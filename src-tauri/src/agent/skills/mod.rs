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
//!   study     `<mode root>/skills` only (the same isolation as creative)
//!
//! [`catalog`] keeps that inventory live for running sessions.

use super::home::{self, AgentMode};
use std::path::{Path, PathBuf};

mod catalog;

pub use catalog::{shared_catalog, SeenSkills, SkillCatalog, SkillChangeHook, SkillWatch};

/// Virtual root of the research-method skills bundled into the invest mode.
/// The settings page lists it like any other root; nothing is read from disk.
pub const INVEST_BUILTIN_ROOT: &str = "builtin:invest";

/// The built-in invest skills (name, SKILL.md source), compiled into the
/// binary so the app ships its research methods without writing files.
pub const INVEST_BUILTIN_SKILLS: &[(&str, &str)] = &[
    (
        "full-analysis",
        include_str!("../../../resources/agents/invest/skills/full-analysis/SKILL.md"),
    ),
    (
        "company-snapshot",
        include_str!("../../../resources/agents/invest/skills/company-snapshot/SKILL.md"),
    ),
    (
        "technical-analysis",
        include_str!("../../../resources/agents/invest/skills/technical-analysis/SKILL.md"),
    ),
    (
        "earnings-review",
        include_str!("../../../resources/agents/invest/skills/earnings-review/SKILL.md"),
    ),
    (
        "risk-assessment",
        include_str!("../../../resources/agents/invest/skills/risk-assessment/SKILL.md"),
    ),
    (
        "thesis-review",
        include_str!("../../../resources/agents/invest/skills/thesis-review/SKILL.md"),
    ),
    (
        "scenario-analysis",
        include_str!("../../../resources/agents/invest/skills/scenario-analysis/SKILL.md"),
    ),
    (
        "performance-comparison",
        include_str!("../../../resources/agents/invest/skills/performance-comparison/SKILL.md"),
    ),
];

fn builtin_content(name: &str) -> Option<&'static str> {
    INVEST_BUILTIN_SKILLS
        .iter()
        .find(|(builtin_name, _)| *builtin_name == name)
        .map(|(_, content)| *content)
}

#[cfg(test)]
mod tests;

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
    /// Listed in the mode's `disabledSkills`: the settings page still shows it
    /// (so the switch can turn it back on), but nothing can load it.
    pub disabled: bool,
}

impl SkillInfo {
    /// Whether the model's catalog may list this skill.
    pub fn model_visible(&self) -> bool {
        !self.disable_model_invocation && !self.disabled
    }

    /// Everything a change could alter: a changed description, path or flag
    /// must count as "updated" for the live catalog.
    pub fn fingerprint(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}",
            self.name,
            self.description,
            self.path,
            self.root,
            self.user_invocable,
            self.disable_model_invocation,
            self.disabled
        )
    }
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
        // Creative and study read only their own root: a mode must not inherit
        // another mode's skills, and neither reads a code project.
        AgentMode::Creative | AgentMode::Study => vec![SkillRoot {
            path: home::mode_skills_dir(root),
            source: "vault",
        }],
        // The invest agent's **per-instrument** bundles are not skills of this
        // registry: `read_skill` reads them by the session's scope, so one
        // instrument can never reach another's. Here the route is the same as
        // the other non-project modes: its own root plus `skillDirs`.
        AgentMode::Invest => {
            let mut roots = vec![SkillRoot {
                path: home::mode_skills_dir(root),
                source: "vault",
            }];
            roots.extend(extra.iter().map(|dir| SkillRoot {
                path: PathBuf::from(dir),
                source: "custom",
            }));
            // Research-method skills ship with the app, lowest precedence: a
            // same-named file skill in a scanned directory wins.
            roots.push(SkillRoot {
                path: PathBuf::from(INVEST_BUILTIN_ROOT),
                source: "builtin",
            });
            roots
        }
    }
}

impl SkillRegistry {
    /// Scans the mode's roots. Each direct subdirectory may hold a `SKILL.md`.
    /// A duplicated name keeps the first (highest-precedence) definition. A
    /// name listed in `disabled` is still collected but marked, so the settings
    /// page can show the switch that turns it back on; [`SkillInfo::disabled`]
    /// is what the readers gate on.
    pub fn discover(
        mode: AgentMode,
        root: &Path,
        workdir: Option<&Path>,
        extra: &[String],
        disabled: &[String],
    ) -> SkillRegistry {
        Self::scan(&roots_for(mode, root, workdir, extra), disabled)
    }

    /// The scan itself, over roots the caller resolved once (the live catalog
    /// keeps them across refreshes).
    pub fn scan(roots: &[SkillRoot], disabled: &[String]) -> SkillRegistry {
        let mut skills: Vec<SkillInfo> = Vec::new();
        for root in roots {
            if root.path.to_string_lossy() == INVEST_BUILTIN_ROOT {
                for (fallback, content) in INVEST_BUILTIN_SKILLS {
                    let (block, _) = split_frontmatter(content);
                    let front = parse_frontmatter(block);
                    let name = front.name.unwrap_or_else(|| (*fallback).to_string());
                    if skills.iter().any(|s| s.name == name) {
                        continue;
                    }
                    let is_disabled = disabled.iter().any(|d| d == &name);
                    skills.push(SkillInfo {
                        description: front.description.unwrap_or_default(),
                        path: format!("{INVEST_BUILTIN_ROOT}/{name}/SKILL.md"),
                        source: root.source.to_string(),
                        root: root.path.to_string_lossy().to_string(),
                        user_invocable: front.user_invocable.unwrap_or(true),
                        disable_model_invocation: front.disable_model_invocation.unwrap_or(false),
                        disabled: is_disabled,
                        name,
                    });
                }
                continue;
            }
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
                if skills.iter().any(|s| s.name == name) {
                    continue;
                }
                let is_disabled = disabled.iter().any(|d| d == &name);
                skills.push(SkillInfo {
                    name,
                    description: front.description.unwrap_or_default(),
                    path: skill_md.to_string_lossy().to_string(),
                    source: root.source.to_string(),
                    root: root.path.to_string_lossy().to_string(),
                    user_invocable: front.user_invocable.unwrap_or(true),
                    disable_model_invocation: front.disable_model_invocation.unwrap_or(false),
                    disabled: is_disabled,
                });
            }
        }
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        SkillRegistry { skills }
    }

    /// The inventory's identity: a refresh that produces the same signature
    /// adopted nothing, so no generation and no announcement is spent on it.
    pub fn signature(&self) -> Vec<String> {
        self.skills.iter().map(SkillInfo::fingerprint).collect()
    }

    /// The skill as the reader (the model, or the client for a skill the model
    /// must not load) receives it: its identity, the directory its relative
    /// paths resolve against, its body with `args` substituted, and the
    /// sibling files it may read. `None` when the name is unknown or unreadable.
    pub fn load(&self, name: &str, args: &str) -> Option<String> {
        let info = self.skills.iter().find(|s| s.name == name)?;
        // Off means off everywhere: the model, the `/` menu and a typed
        // `/name` all read through this registry, so one gate closes them.
        if info.disabled {
            return None;
        }
        let builtin = info.source == "builtin";
        let content = if builtin {
            builtin_content(&info.name)?.to_string()
        } else {
            std::fs::read_to_string(&info.path).ok()?
        };
        // The frontmatter is the registry's input, not the reader's: only the
        // body is instructions.
        let (_, body) = split_frontmatter(&content);
        let dir = Path::new(&info.path).parent();
        let mut out = if builtin {
            format!(
                "# Skill: {}\n\nBuilt-in research method bundled with bnote (no files on disk; follow it as written).\n\n{}",
                info.name,
                substitute_args(body.trim(), args)
            )
        } else {
            format!(
                "# Skill: {}\n\nBase directory for this skill: {}\nRelative paths in this skill resolve against that directory.\n\n{}",
                info.name,
                dir.map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
                substitute_args(body.trim(), args)
            )
        };
        // mention sibling files so the model can read_file them
        if !builtin {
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
        if info.disabled {
            return Err(format!(
                "skill '{}' is disabled in the settings; the user can re-enable it",
                name
            ));
        }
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
