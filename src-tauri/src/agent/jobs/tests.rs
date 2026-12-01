use super::*;

fn temp_dir(tag: &str) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "bnote-jobs-{}-{}-{}",
        tag,
        std::process::id(),
        unique
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[tokio::test]
async fn a_detached_job_reports_its_completion_once() {
    let registry = JobRegistry::memory();
    let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
    assert!(job.detach(), "a running job can be detached");
    assert!(!job.detach(), "the second detach is a no-op");
    assert!(job.claim_notification());
    assert!(
        !job.claim_notification(),
        "the completion wake is delivered once"
    );
    job.push(b"hello");
    assert!(registry.finish(&job, JobStatus::Done { ok: true, code: 0 }));
    assert_eq!(job.status(), JobStatus::Done { ok: true, code: 0 });
    assert!(!registry.finish(&job, JobStatus::Stopped));
}

#[tokio::test]
async fn a_finish_in_the_detach_window_is_not_lost() {
    let registry = JobRegistry::memory();
    let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
    registry.finish(&job, JobStatus::Done { ok: true, code: 0 });
    assert!(
        !job.detach(),
        "a finished job must not become a background task"
    );
}

#[test]
fn ids_are_prefixed_and_never_reused_after_a_reload() {
    let dir = temp_dir("ids");
    {
        let registry = JobRegistry::persisted(dir.clone());
        let a = registry.new_job(JobKind::Shell, "one", None, None, "s1", false);
        let b = registry.new_job(JobKind::Agent, "two", None, None, "s1", false);
        assert_eq!(a.id, "b1");
        assert_eq!(b.id, "a2");
        registry.finish(&a, JobStatus::Done { ok: true, code: 0 });
    }
    let registry = JobRegistry::persisted(dir.clone());
    let c = registry.new_job(JobKind::Shell, "three", None, None, "s1", false);
    assert_eq!(c.id, "b3", "the high-water mark survives the reload");
    assert_eq!(
        registry.interrupted().len(),
        1,
        "a running job from the previous process is reported as interrupted"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn output_read_since_returns_only_the_new_part() {
    let registry = JobRegistry::memory();
    let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
    job.push(b"first\n");
    let mark = job.mark();
    job.push(b"second\n");
    assert_eq!(job.read_since(mark), "second\n");
    assert_eq!(job.read_since(0), "first\nsecond\n");
}

#[test]
fn normalize_accepts_legacy_numeric_ids() {
    assert_eq!(normalize_id("3"), Some("b3".into()));
    assert_eq!(normalize_id("b3"), Some("b3".into()));
    assert_eq!(normalize_id("a-1"), Some("a-1".into()));
    assert_eq!(normalize_id("  "), None);
}
