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
    /// Frontmatter `argument-hint`: the dim hint shown after `/name ` in the
    /// composer, as in CC.
    pub argument_hint: String,
    /// Frontmatter `arguments` (positional names): drive the progressive
    /// `[name]` hint in the composer and the named `$name` substitution.
    pub argument_names: Vec<String>,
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
            "{}|{}|{}|{}|{}|{}|{}|{}|{}",
            self.name,
            self.description,
            self.path,
            self.root,
            self.user_invocable,
            self.disable_model_invocation,
            self.disabled,
            self.argument_hint,
            self.argument_names.join("\u{1f}")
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
                        argument_hint: front.argument_hint.unwrap_or_default(),
                        argument_names: front.arguments,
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
                    argument_hint: front.argument_hint.unwrap_or_default(),
                    argument_names: front.arguments,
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
                substitute_args(body.trim(), args, &info.argument_names)
            )
        } else {
            format!(
                "# Skill: {}\n\nBase directory for this skill: {}\nRelative paths in this skill resolve against that directory.\n\n{}",
                info.name,
                dir.map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
                substitute_args(body.trim(), args, &info.argument_names)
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

/// The skill body's argument substitution, aligned with CC's
/// `argumentSubstitution`: named `$name` (frontmatter `arguments`, mapped to
/// positions), indexed `$ARGUMENTS[n]`, shorthand `$n` (0-based, so `$0` is the
/// first argument), and the full `$ARGUMENTS`. When the body has no placeholder
/// at all and arguments were given, `ARGUMENTS: <args>` is appended, so an
/// author opts in by writing one.
fn substitute_args(body: &str, args: &str, names: &[String]) -> String {
    let positional = parse_skill_arguments(args);
    let mut content = body.to_string();
    // Named arguments first, then the indexed form before `$n` and the bare
    // `$ARGUMENTS`, so `$ARGUMENTS[0]` never degenerates to `<all args>[0]`.
    for (index, name) in names.iter().enumerate() {
        let value = positional.get(index).map(String::as_str).unwrap_or("");
        content = replace_named(&content, name, value);
    }
    content = replace_indexed(&content, &positional);
    content = replace_shorthand(&content, &positional);
    content = content.replace("$ARGUMENTS", args);
    if content == body && !args.is_empty() {
        content.push_str("\n\nARGUMENTS: ");
        content.push_str(args);
    }
    content
}

/// JS `\w`: an ASCII letter, digit or underscore.
fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `$name` substituted when not followed by `[` or a word character (CC's
/// `\$name(?![\[\w])`).
fn replace_named(content: &str, name: &str, value: &str) -> String {
    if name.is_empty() {
        return content.to_string();
    }
    let token = format!("${name}");
    let mut out = String::with_capacity(content.len());
    let mut rest = content;
    while let Some(at) = rest.find(&token) {
        out.push_str(&rest[..at]);
        let tail = &rest[at + token.len()..];
        let blocked = tail.starts_with('[') || tail.chars().next().is_some_and(|c| is_word_char(c));
        if blocked {
            out.push_str(&token);
        } else {
            out.push_str(value);
        }
        rest = tail;
    }
    out.push_str(rest);
    out
}

/// `$ARGUMENTS[n]` substituted from the parsed arguments.
fn replace_indexed(content: &str, positional: &[String]) -> String {
    const PREFIX: &str = "$ARGUMENTS[";
    let mut out = String::with_capacity(content.len());
    let mut rest = content;
    while let Some(at) = rest.find(PREFIX) {
        out.push_str(&rest[..at]);
        let tail = &rest[at + PREFIX.len()..];
        let digits = tail.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits > 0 && tail[digits..].starts_with(']') {
            let index: usize = tail[..digits].parse().unwrap_or(usize::MAX);
            out.push_str(positional.get(index).map(String::as_str).unwrap_or(""));
            rest = &tail[digits + 1..];
        } else {
            out.push_str(PREFIX);
            rest = tail;
        }
    }
    out.push_str(rest);
    out
}

/// Shorthand `$0`, `$1`, ... substituted from the parsed arguments (CC's
/// `\$(\d+)(?!\w)`).
fn replace_shorthand(content: &str, positional: &[String]) -> String {
    let mut out = String::with_capacity(content.len());
    let mut rest = content;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        let tail = &rest[at + 1..];
        let digits = tail.chars().take_while(|c| c.is_ascii_digit()).count();
        let blocked = digits > 0 && tail[digits..].chars().next().is_some_and(is_word_char);
        if digits > 0 && !blocked {
            let index: usize = tail[..digits].parse().unwrap_or(usize::MAX);
            out.push_str(positional.get(index).map(String::as_str).unwrap_or(""));
            rest = &tail[digits..];
        } else {
            out.push('$');
            rest = tail;
        }
    }
    out.push_str(rest);
    out
}

/// The positional arguments of a skill invocation, parsed the way CC's
/// `parseArguments` (shell-quote) does: quoted runs stay one argument, a
/// backslash escapes the next character, unquoted shell operators separate
/// arguments, and an unbalanced quote falls back to the whitespace split.
fn parse_skill_arguments(args: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    let mut chars = args.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some('"') => {
                if ch == '"' {
                    quote = None;
                } else if ch == '\\' {
                    match chars.peek().copied() {
                        Some(next @ ('$' | '`' | '"' | '\\' | '\n')) => {
                            current.push(next);
                            chars.next();
                        }
                        _ => current.push('\\'),
                    }
                    started = true;
                } else {
                    current.push(ch);
                    started = true;
                }
            }
            Some(_) => {
                if ch == '\'' {
                    quote = None;
                } else {
                    current.push(ch);
                    started = true;
                }
            }
            None => match ch {
                '\'' | '"' => {
                    quote = Some(ch);
                    started = true;
                }
                '\\' => {
                    let Some(next) = chars.next() else {
                        return args.split_whitespace().map(str::to_string).collect();
                    };
                    current.push(next);
                    started = true;
                }
                c if c.is_whitespace() => {
                    if started {
                        out.push(std::mem::take(&mut current));
                        started = false;
                    }
                }
                '|' | '&' | ';' | '<' | '>' => {
                    if started {
                        out.push(std::mem::take(&mut current));
                        started = false;
                    }
                }
                c => {
                    current.push(c);
                    started = true;
                }
            },
        }
    }
    if quote.is_some() {
        return args.split_whitespace().map(str::to_string).collect();
    }
    if started {
        out.push(current);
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
    argument_hint: Option<String>,
    arguments: Vec<String>,
}

fn parse_frontmatter(block: &str) -> Frontmatter {
    let mut front = Frontmatter::default();
    // A `arguments:` with no inline value opens a YAML block list.
    let mut block_list = false;
    for line in block.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim() == "---" {
            continue;
        }
        if block_list {
            if let Some(item) = line.trim().strip_prefix("- ") {
                if let Some(name) = argument_name(item) {
                    front.arguments.push(name);
                }
                continue;
            }
            block_list = false;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let raw = value.trim();
        let value = raw.trim_matches('"').trim_matches('\'');
        match key.trim() {
            "name" => front.name = Some(value.to_string()),
            "description" => front.description = Some(value.to_string()),
            "user-invocable" => front.user_invocable = parse_bool(value),
            "disable-model-invocation" => front.disable_model_invocation = parse_bool(value),
            "argument-hint" => {
                if !value.is_empty() {
                    front.argument_hint = Some(value.to_string());
                }
            }
            "arguments" => {
                if raw.is_empty() {
                    block_list = true;
                } else {
                    front.arguments = parse_argument_names(raw);
                }
            }
            _ => {}
        }
    }
    front
}

/// `arguments` frontmatter: a space-separated string, a `[a, b]` flow list, or
/// block list items (collected by the caller). Empty and all-digit names are
/// dropped — digits conflict with the `$n` shorthand, as in CC.
fn parse_argument_names(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    let raw: Vec<&str> = match trimmed.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        Some(inner) => inner.split(',').collect(),
        None => trimmed.split_whitespace().collect(),
    };
    raw.into_iter().filter_map(argument_name).collect()
}

fn argument_name(raw: &str) -> Option<String> {
    let name = raw.trim().trim_matches('"').trim_matches('\'');
    if name.is_empty() || name.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(name.to_string())
}

fn parse_bool(value: &str) -> Option<bool> {
    match value {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}
