use super::manager::*;
use super::*;

fn tmpdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bnote-codelsp-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn builtin_covers_the_four_core_languages() {
    assert_eq!(
        builtin_server("typescript").unwrap().command,
        "typescript-language-server"
    );
    assert_eq!(
        builtin_server("typescript").unwrap().args,
        vec!["--stdio".to_string()]
    );
    assert_eq!(builtin_server("rust").unwrap().command, "rust-analyzer");
    assert_eq!(builtin_server("go").unwrap().command, "gopls");
    assert_eq!(builtin_server("python").unwrap().command, "ty");
    assert_eq!(
        builtin_server("python").unwrap().args,
        vec!["server".to_string()]
    );
    assert!(builtin_server("cobol").is_none());
}

#[test]
fn project_config_overrides_builtin() {
    let root = tmpdir("override");
    std::fs::create_dir_all(root.join(".agents")).unwrap();
    std::fs::write(
        root.join(".agents/lsp.json"),
        r#"{"languages":{"go":{"command":"/opt/gopls","args":["-x"]}}}"#,
    )
    .unwrap();
    let r = resolve_server(&root, "go", "", None).unwrap();
    assert_eq!(r.config.command, "/opt/gopls");
    assert_eq!(r.config.args, vec!["-x".to_string()]);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn global_overrides_builtin_but_project_overrides_global() {
    let root = tmpdir("layers");
    std::fs::create_dir_all(root.join(".agents")).unwrap();
    std::fs::write(
        root.join(".agents/lsp.json"),
        r#"{"languages":{"go":{"command":"project-go"}}}"#,
    )
    .unwrap();
    let global = ServerConfig {
        command: "global-go".to_string(),
        ..Default::default()
    };
    // The project layer wins.
    let r = resolve_server(&root, "go", "", Some(&global)).unwrap();
    assert_eq!(r.config.command, "project-go");
    // A language the project does not override takes the global layer.
    let r = resolve_server(&root, "rust", "", Some(&global)).unwrap();
    assert_eq!(r.config.command, "global-go");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn an_external_document_keeps_the_project_workspace() {
    let root = tmpdir("server-root-abs");
    std::fs::create_dir_all(root.join("course")).unwrap();
    std::fs::write(root.join("course/pyproject.toml"), "").unwrap();
    let external = "/Users/someone/Library/Caches/typescript/5.9/node_modules/@types/node/url.d.ts";
    // Python normally follows the file down to its subproject; an absolute
    // path must not drag the workspace out of the project.
    assert_eq!(server_root(&root, "python", external), root);
    assert_eq!(
        server_root(&root, "python", "course/a.py"),
        root.join("course")
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn disabled_language_resolves_to_disabled() {
    let root = tmpdir("disabled");
    std::fs::create_dir_all(root.join(".agents")).unwrap();
    std::fs::write(root.join(".agents/lsp.json"), r#"{"disabled":["python"]}"#).unwrap();
    let r = resolve_server(&root, "python", "", None).unwrap();
    assert!(r.disabled);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn broken_project_config_is_ignored() {
    let root = tmpdir("broken");
    std::fs::create_dir_all(root.join(".agents")).unwrap();
    std::fs::write(root.join(".agents/lsp.json"), "{ not json").unwrap();
    let r = resolve_server(&root, "rust", "", None).unwrap();
    assert_eq!(r.config.command, "rust-analyzer");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn python_uses_root_venv_when_present() {
    let root = tmpdir("venv");
    std::fs::create_dir_all(root.join(".venv/bin")).unwrap();
    std::fs::write(root.join(".venv/bin/python"), "").unwrap();
    let r = resolve_server(&root, "python", "", None).unwrap();
    let venv = root.join(".venv").to_string_lossy().to_string();
    assert_eq!(r.config.env.get("VIRTUAL_ENV"), Some(&venv));
    let path = r
        .config
        .env
        .get("PATH")
        .expect("PATH must be prefixed with the venv bin");
    assert_eq!(
        std::env::split_paths(path).next(),
        Some(root.join(".venv/bin"))
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn python_falls_back_to_venv_dir_and_ignores_empty_dirs() {
    let root = tmpdir("venv2");
    // A .venv without bin/python is not a virtual environment.
    std::fs::create_dir_all(root.join(".venv")).unwrap();
    std::fs::create_dir_all(root.join("venv/bin")).unwrap();
    std::fs::write(root.join("venv/bin/python3"), "").unwrap();
    let r = resolve_server(&root, "python", "", None).unwrap();
    assert_eq!(
        r.config.env.get("VIRTUAL_ENV"),
        Some(&root.join("venv").to_string_lossy().to_string())
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn python_without_venv_gets_no_env_override() {
    let root = tmpdir("novenv");
    let r = resolve_server(&root, "python", "", None).unwrap();
    assert!(r.config.env.is_empty());
    // Other languages never touch the venv (it is not injected even when the
    // venv directory exists).
    std::fs::create_dir_all(root.join(".venv/bin")).unwrap();
    std::fs::write(root.join(".venv/bin/python"), "").unwrap();
    let r = resolve_server(&root, "rust", "", None).unwrap();
    assert!(r.config.env.is_empty());
    let _ = std::fs::remove_dir_all(&root);
}

/// The repository of several assignments, each with its own venv: opening
/// the parent has to serve every subproject (the reported torch bug).
fn multi_project(name: &str) -> PathBuf {
    let root = tmpdir(name);
    for (dir, module) in [("assignment1", "torch"), ("assignment2", "einops")] {
        let venv = root.join(dir).join(".venv/bin");
        std::fs::create_dir_all(&venv).unwrap();
        std::fs::write(venv.join("python"), "").unwrap();
        std::fs::write(root.join(dir).join("pyproject.toml"), "").unwrap();
        std::fs::create_dir_all(root.join(dir).join("pkg")).unwrap();
        std::fs::write(root.join(dir).join("pkg").join(format!("{module}.py")), "").unwrap();
    }
    root
}

#[test]
fn a_file_resolves_to_its_own_subproject() {
    let root = multi_project("subproject");
    // A file two levels down still resolves to the assignment that owns it.
    assert_eq!(
        server_root(&root, "python", "assignment1/pkg/torch.py"),
        root.join("assignment1")
    );
    assert_eq!(
        server_root(&root, "python", "assignment2/pkg/einops.py"),
        root.join("assignment2")
    );
    // The venv handed to ty is that subproject's, not the project's.
    let r = resolve_server(&root, "python", "assignment2/pkg/einops.py", None).unwrap();
    assert_eq!(
        r.config.env.get("VIRTUAL_ENV"),
        Some(&root.join("assignment2/.venv").to_string_lossy().to_string())
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_file_without_a_manifest_or_venv_above_falls_back_to_the_project() {
    let root = multi_project("fallback");
    std::fs::write(root.join("loose.py"), "").unwrap();
    assert_eq!(server_root(&root, "python", "loose.py"), root);
    // A directory that is neither a project nor holds a venv does not stop
    // the walk: the nearest ancestor that qualifies wins.
    std::fs::create_dir_all(root.join("scratch")).unwrap();
    assert_eq!(server_root(&root, "python", "scratch/try.py"), root);
    // Other languages never split: one server per project.
    assert_eq!(
        server_root(&root, "typescript", "assignment1/pkg/a.ts"),
        root
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn the_root_venv_still_wins_for_files_at_the_root() {
    let root = multi_project("rootvenv");
    let venv = root.join(".venv/bin");
    std::fs::create_dir_all(&venv).unwrap();
    std::fs::write(venv.join("python"), "").unwrap();
    assert_eq!(server_root(&root, "python", "run.py"), root);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn ty_gets_the_subproject_environment_as_active_environment() {
    let root = multi_project("activeenv");
    let settings = python_environment_settings("python", &root.join("assignment1"));
    let env = settings
        .pointer("/pythonExtension/activeEnvironment/executable/uri")
        .and_then(Value::as_str)
        .expect("the activeEnvironment must name the interpreter");
    assert!(env.ends_with("assignment1/.venv/bin/python"), "{}", env);
    assert_eq!(
        settings
            .pointer("/pythonExtension/activeEnvironment/executable/sysPrefix")
            .and_then(Value::as_str),
        Some(root.join("assignment1/.venv").to_string_lossy().as_ref())
    );
    // No venv, no configuration: ty probes the workspace itself.
    assert_eq!(python_environment_settings("python", &root), json!({}));
    // Non-Python servers get nothing at all.
    assert!(python_environment_settings("rust", &root.join("assignment1")).is_null());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn user_env_wins_over_detected_venv() {
    let root = tmpdir("venvuser");
    std::fs::create_dir_all(root.join(".venv/bin")).unwrap();
    std::fs::write(root.join(".venv/bin/python"), "").unwrap();
    std::fs::create_dir_all(root.join(".agents")).unwrap();
    std::fs::write(
        root.join(".agents/lsp.json"),
        r#"{"languages":{"python":{"env":{"VIRTUAL_ENV":"/opt/py"}}}}"#,
    )
    .unwrap();
    let r = resolve_server(&root, "python", "", None).unwrap();
    assert_eq!(
        r.config.env.get("VIRTUAL_ENV").map(String::as_str),
        Some("/opt/py")
    );
    let _ = std::fs::remove_dir_all(&root);
}
