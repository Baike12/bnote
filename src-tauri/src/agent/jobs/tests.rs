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
fn a_capped_page_reports_the_cursor_it_delivered() {
    let registry = JobRegistry::memory();
    let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
    job.push(b"abcdefghij");
    let (text, cursor) = job.read_since_page(0, 4);
    assert!(text.starts_with("abcd"), "{text}");
    assert!(text.contains("truncated"), "{text}");
    assert_eq!(cursor, 4, "the cursor stops where the visible text stops");
    let (rest, end) = job.read_since_page(cursor, 100);
    assert_eq!(rest, "efghij");
    assert_eq!(end, 10, "the second page reaches the end");
}

#[test]
fn normalize_accepts_legacy_numeric_ids() {
    assert_eq!(normalize_id("3"), Some("b3".into()));
    assert_eq!(normalize_id("b3"), Some("b3".into()));
    assert_eq!(normalize_id("a-1"), Some("a-1".into()));
    assert_eq!(normalize_id("  "), None);
}

#[test]
fn the_start_signal_describes_a_registered_job() {
    // The session's observer reads the job back (it emits only background
    // tasks), so the job must already be in the table when `Started` fires.
    let registry = JobRegistry::memory();
    let lookup = registry.clone();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(None::<Option<bool>>));
    let recorded = seen.clone();
    registry.observe(std::sync::Arc::new(move |signal| {
        if let JobSignal::Started { id } = signal {
            *recorded.lock().unwrap() = Some(lookup.get(&id).map(|job| job.background()));
        }
    }));
    let job = registry.new_job(JobKind::Shell, "build", None, None, "s1", true);
    assert_eq!(job.id, "b1");
    assert_eq!(
        *seen.lock().unwrap(),
        Some(Some(true)),
        "Started must fire after registration, carrying the background flag"
    );
}

#[test]
fn background_infos_lists_only_background_tasks() {
    let registry = JobRegistry::memory();
    let foreground = registry.new_job(JobKind::Shell, "mkdir -p vendor", None, None, "s1", false);
    let detached = registry.new_job(JobKind::Shell, "npm run build", None, None, "s1", true);
    let ids = || -> Vec<String> {
        registry
            .background_infos(64)
            .into_iter()
            .map(|info| info.id)
            .collect()
    };
    // A foreground command is a supervision job: the panel and TaskOutput must
    // not see it as a background task.
    assert_eq!(ids(), vec![detached.id.clone()]);
    assert!(
        registry.get(&foreground.id).is_some(),
        "the registry still supervises the foreground command"
    );
    // A timeout promoted it: from now on it is a background task.
    assert!(registry.detach_job(&foreground));
    assert_eq!(ids(), vec![foreground.id.clone(), detached.id.clone()]);
    assert!(registry
        .background_infos(64)
        .iter()
        .all(|info| info.background));
}

#[test]
fn a_detach_is_persisted_immediately() {
    let dir = temp_dir("detach-persist");
    let id = {
        let registry = JobRegistry::persisted(dir.clone());
        let job = registry.new_job(JobKind::Shell, "build", None, None, "s1", false);
        assert!(registry.detach_job(&job));
        job.id.clone()
    };
    let raw = std::fs::read_to_string(dir.join(format!("{id}.json"))).unwrap();
    let record: JobRecord = serde_json::from_str(&raw).unwrap();
    assert!(
        record.background,
        "a task that outlives its foreground waiter survives a restart as a background task"
    );
    let registry = JobRegistry::persisted(dir.clone());
    let restored = registry.get(&id).expect("the record reloads");
    assert!(restored.background());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_record_without_the_flag_reads_as_a_foreground_command() {
    // Records written before the field existed carry no `background`; they
    // must read as foreground commands, not resurrect as background tasks.
    let record: JobRecord = serde_json::from_str(
        r#"{"id":"b9","kind":"shell","label":"cat x","startedAt":1,"status":{"state":"done","ok":true,"code":0}}"#,
    )
    .unwrap();
    assert!(!record.background);
    let job = Job::from_record(&record);
    assert!(!job.background());
    assert!(!job.info(16).background);
}
