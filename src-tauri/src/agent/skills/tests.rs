use super::catalog::{SeenSkills, SkillCatalog};
use super::home::{self, AgentMode};
use super::{roots_for, SkillInfo, SkillRegistry};
use std::path::{Path, PathBuf};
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
fn a_higher_precedence_skill_wins_and_disabled_names_are_listed_but_refused() {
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
    // The switch needs the row: the name stays in the inventory, flagged.
    let hidden = registry
        .skills
        .iter()
        .find(|s| s.name == "hidden")
        .expect("a disabled skill is still listed");
    assert!(hidden.disabled);
    assert!(!dup[0].disabled);
    assert!(registry.load("hidden", "").is_none());
    assert!(registry
        .model_load("hidden", "")
        .unwrap_err()
        .contains("disabled"));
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
    let registry = SkillRegistry::discover(AgentMode::Coding, &vault_root, Some(&nested), &[], &[]);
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
fn creative_and_study_read_only_their_own_root() {
    let root = temp("creative");
    skill(&home::mode_skills_dir(&root), "mine", "the mode's own root");
    let project = temp("creative-project");
    skill(&project.join(".agents/skills"), "borrowed", "coding only");
    for mode in [AgentMode::Creative, AgentMode::Study] {
        let registry = SkillRegistry::discover(mode, &root, Some(&project), &[], &[]);
        assert_eq!(registry.skills.len(), 1, "{}", mode.id());
        assert_eq!(registry.skills[0].name, "mine", "{}", mode.id());
    }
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
        "Target: $0\nText: $ARGUMENTS\n",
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
fn substitution_matches_cc_named_indexed_and_shorthand() {
    let root = temp("cc-args");
    let skills = home::mode_skills_dir(&root);
    skill_with(
        &skills,
        "doc",
        "description: doc\narguments: target format\nargument-hint: \"<target> [format]\"\n",
        "zero: $0\nnamed: $target/$format\nindexed: $ARGUMENTS[1]\nshorthand: $1\nedge: $targetX\nfull: $ARGUMENTS\n",
    );
    let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
    let info = registry.skills.iter().find(|s| s.name == "doc").unwrap();
    assert_eq!(info.argument_names, vec!["target", "format"]);
    assert_eq!(info.argument_hint, "<target> [format]");

    let body = registry.load("doc", "posts/a.md \"my blog\"").unwrap();
    assert!(body.contains("zero: posts/a.md"), "{}", body);
    assert!(body.contains("named: posts/a.md/my blog"), "{}", body);
    assert!(body.contains("indexed: my blog"), "{}", body);
    assert!(body.contains("shorthand: my blog"), "{}", body);
    assert!(
        body.contains("edge: $targetX"),
        "a longer word is not the named argument: {}",
        body
    );
    assert!(
        body.contains("full: posts/a.md \"my blog\""),
        "the full placeholder keeps the raw arguments: {}",
        body
    );
    assert!(
        !body.contains("ARGUMENTS: posts/a.md"),
        "a used placeholder suppresses the trailer"
    );
}

#[test]
fn a_named_argument_does_not_eat_the_longer_placeholder() {
    let root = temp("named-prefix");
    skill_with(
        &home::mode_skills_dir(&root),
        "p",
        "description: p\narguments: ARG\n",
        "short: $ARG\nindexed: $ARGUMENTS[0]\n",
    );
    let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
    let body = registry.load("p", "one two").unwrap();
    assert!(body.contains("short: one"), "{}", body);
    assert!(
        body.contains("indexed: one"),
        "the named argument must not match inside $ARGUMENTS: {}",
        body
    );
}

#[test]
fn argument_names_accept_flow_and_block_lists() {
    let root = temp("arg-lists");
    let skills = home::mode_skills_dir(&root);
    skill_with(
        &skills,
        "flow",
        "description: flow\narguments: [a, b]\n",
        "body\n",
    );
    skill_with(
        &skills,
        "block",
        "description: block\narguments:\n  - one\n  - two\n",
        "body\n",
    );
    let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
    let by_name = |name: &str| registry.skills.iter().find(|s| s.name == name).unwrap();
    assert_eq!(by_name("flow").argument_names, vec!["a", "b"]);
    assert_eq!(by_name("block").argument_names, vec!["one", "two"]);
    assert!(by_name("flow").argument_hint.is_empty());
}

#[test]
fn quoted_arguments_stay_one_token_and_an_unclosed_quote_falls_back() {
    let root = temp("quotes");
    skill_with(
        &home::mode_skills_dir(&root),
        "q",
        "description: q\n",
        "a=$0 b=$1\n",
    );
    let registry = SkillRegistry::discover(AgentMode::Coding, &root, None, &[], &[]);
    let quoted = registry.load("q", "\"hello world\" second").unwrap();
    assert!(quoted.contains("a=hello world b=second"), "{}", quoted);
    // shell-quote fails on the unbalanced quote, so CC falls back to whitespace.
    let broken = registry.load("q", "\"hello world").unwrap();
    assert!(broken.contains("a=\"hello b=world"), "{}", broken);
}

#[test]
fn a_refresh_adopts_an_added_or_edited_skill_once() {
    let root = temp("catalog");
    let catalog = SkillCatalog::load(AgentMode::Study, &root, None, &[], &[]);
    let (generation, snapshot) = catalog.snapshot();
    assert!(snapshot.skills.is_empty());

    skill(&home::mode_skills_dir(&root), "live", "first");
    assert!(catalog.refresh());
    let (next_generation, snapshot) = catalog.snapshot();
    assert_eq!(next_generation, generation + 1);
    assert_eq!(snapshot.skills.len(), 1);
    assert_eq!(snapshot.skills[0].description, "first");

    // An unchanged rescan adopts nothing: no generation, no announcement.
    assert!(!catalog.refresh());
    assert_eq!(catalog.snapshot().0, next_generation);

    skill(&home::mode_skills_dir(&root), "live", "second");
    assert!(catalog.refresh());
    assert_eq!(catalog.snapshot().1.skills[0].description, "second");
}

#[test]
fn the_model_is_told_only_about_skills_it_has_not_seen() {
    let root = temp("delta");
    let skills_dir = home::mode_skills_dir(&root);
    let scan = || SkillRegistry::scan(&roots_for(AgentMode::Study, &root, None, &[]), &[]);
    skill(&skills_dir, "one", "first");
    let mut seen = SeenSkills::default();
    seen.reset(1, &scan());
    assert!(
        seen.take_delta(1, &scan()).is_empty(),
        "same generation, no delta"
    );

    skill(&skills_dir, "two", "brand new");
    let added = seen.take_delta(2, &scan());
    assert_eq!(
        added.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
        vec!["two"]
    );
    assert!(seen.take_delta(2, &scan()).is_empty(), "announced once");

    // An edited description is an update of the same name.
    skill(&skills_dir, "one", "changed");
    assert_eq!(seen.take_delta(3, &scan()).len(), 1);
    assert!(seen.take_delta(3, &scan()).is_empty());

    // A removal is silent but forgotten, so a re-add is announced again.
    std::fs::remove_dir_all(skills_dir.join("two")).unwrap();
    assert!(seen.take_delta(4, &scan()).is_empty());
    skill(&skills_dir, "two", "back again");
    assert_eq!(seen.take_delta(5, &scan()).len(), 1);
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

#[test]
fn invest_bundles_builtin_research_methods_that_files_can_override() {
    let root = temp("invest-builtin");
    let registry = SkillRegistry::discover(AgentMode::Invest, &root, None, &[], &[]);
    let builtin: Vec<&SkillInfo> = registry
        .skills
        .iter()
        .filter(|s| s.source == "builtin")
        .collect();
    assert_eq!(builtin.len(), 8, "eight bundled research methods");
    let full = registry
        .skills
        .iter()
        .find(|s| s.name == "full-analysis")
        .expect("full-analysis");
    assert_eq!(full.source, "builtin");
    assert_eq!(full.root, super::INVEST_BUILTIN_ROOT);
    let loaded = registry
        .model_load("full-analysis", "")
        .expect("load builtin");
    assert!(loaded.contains("invest_record_forecast"), "{loaded}");
    assert!(loaded.contains("invest-fundamentals"), "{loaded}");

    // A same-named file skill in the scanned directory wins over the builtin.
    skill_with(
        &home::mode_skills_dir(&root),
        "technical-analysis",
        "description: custom copy\n",
        "custom body",
    );
    let overridden = SkillRegistry::discover(AgentMode::Invest, &root, None, &[], &[]);
    let technical = overridden
        .skills
        .iter()
        .find(|s| s.name == "technical-analysis")
        .expect("technical-analysis");
    assert_eq!(technical.source, "vault");
    assert_eq!(technical.description, "custom copy");
    assert_eq!(
        overridden
            .skills
            .iter()
            .filter(|s| s.name == "technical-analysis")
            .count(),
        1
    );

    // A disabled builtin stays listed but is refused everywhere.
    let disabled = SkillRegistry::discover(
        AgentMode::Invest,
        &root,
        None,
        &[],
        &["risk-assessment".to_string()],
    );
    let risk = disabled
        .skills
        .iter()
        .find(|s| s.name == "risk-assessment")
        .expect("risk-assessment");
    assert!(risk.disabled);
    assert!(disabled.load("risk-assessment", "").is_none());
    assert!(disabled.model_load("risk-assessment", "").is_err());
}
