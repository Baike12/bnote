use super::*;

/// All jobs of one session, keyed by id. A subagent shares its parent's
/// registry (ids stay unique; the parent can list the child's work), and the
/// child's jobs are killed when the child ends.
#[derive(Default)]
pub struct JobRegistry {
    next: AtomicU64,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    dir: Option<PathBuf>,
    observers: Mutex<Vec<Arc<dyn Fn(JobSignal) + Send + Sync>>>,
}

impl JobRegistry {
    /// A registry with no disk footprint (tests, helper sessions).
    pub fn memory() -> Arc<JobRegistry> {
        Arc::new(JobRegistry::default())
    }

    /// A registry backed by `<dir>/<id>.json` + `<id>.log`. Records left by a
    /// previous process are loaded with `Interrupted`, so a restore never
    /// believes a dead job is still running, and the high-water mark keeps new
    /// ids from colliding with any the conversation already saw.
    pub fn persisted(dir: PathBuf) -> Arc<JobRegistry> {
        let mut next = 0u64;
        if let Ok(raw) = std::fs::read_to_string(dir.join(HIGH_WATER)) {
            next = raw.trim().parse::<u64>().unwrap_or(0);
        }
        let mut registry = JobRegistry {
            next: AtomicU64::new(next),
            jobs: Mutex::new(HashMap::new()),
            dir: Some(dir.clone()),
            observers: Mutex::new(Vec::new()),
        };
        registry.load_records();
        Arc::new(registry)
    }

    fn load_records(&mut self) {
        let Some(dir) = self.dir.clone() else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        let mut max = self.next.load(Ordering::SeqCst);
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(mut record) = serde_json::from_str::<JobRecord>(&raw) else {
                continue;
            };
            if let Some(n) = record.id.get(1..).and_then(|s| s.parse::<u64>().ok()) {
                max = max.max(n);
            }
            if record.status.is_running() {
                record.status = JobStatus::Interrupted;
                let _ = write_json(&path, &record);
            }
            if let Ok(mut map) = self.jobs.lock() {
                map.insert(record.id.clone(), Job::from_record(&record));
            }
        }
        self.next.store(max, Ordering::SeqCst);
    }

    /// The observer receives output/change signals (the session forwards them
    /// to the panel). Set once, after the first session exists.
    pub fn observe(&self, observer: Arc<dyn Fn(JobSignal) + Send + Sync>) {
        if let Ok(mut list) = self.observers.lock() {
            if !list.iter().any(|existing| Arc::ptr_eq(existing, &observer)) {
                list.push(observer.clone());
            }
        }
        if let Ok(map) = self.jobs.lock() {
            for job in map.values() {
                job.attach_observer(observer.clone());
            }
        }
    }

    pub fn dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    /// Creates and registers a job. `wake` = its completion wakes the owner.
    pub fn new_job(
        &self,
        kind: JobKind,
        label: impl Into<String>,
        command: Option<String>,
        cwd: Option<String>,
        owner: impl Into<String>,
        wake: bool,
    ) -> Arc<Job> {
        let n = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let id = format!("{}{}", kind.prefix(), n);
        let output_file = match &self.dir {
            Some(dir) => {
                let _ = std::fs::create_dir_all(dir);
                Some(dir.join(format!("{id}.log")))
            }
            None => None,
        };
        let job = Job::new(
            id,
            kind,
            label.into(),
            command,
            cwd,
            owner.into(),
            wake,
            output_file,
        );
        // Register before announcing: an observer's `Started` handler reads the
        // job back from the registry (the session filters foreground commands
        // by its `background` flag), so a signal must describe a job that is
        // already in the table.
        if let Ok(mut map) = self.jobs.lock() {
            map.insert(job.id.clone(), job.clone());
        }
        self.persist(&job);
        self.write_highwater();
        let observers = self.observers.lock().map(|g| g.clone()).unwrap_or_default();
        for observer in &observers {
            job.attach_observer(observer.clone());
            observer(JobSignal::Started { id: job.id.clone() });
        }
        job
    }

    pub fn get(&self, id: &str) -> Option<Arc<Job>> {
        self.jobs.lock().ok().and_then(|g| g.get(id).cloned())
    }

    pub fn list(&self) -> Vec<Arc<Job>> {
        let mut jobs: Vec<Arc<Job>> = self
            .jobs
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        jobs.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        jobs
    }

    /// Jobs loaded from a previous process (already marked `Interrupted`).
    pub fn interrupted(&self) -> Vec<Arc<Job>> {
        self.list()
            .into_iter()
            .filter(|j| j.status() == JobStatus::Interrupted)
            .collect()
    }

    /// The jobs that are background tasks, in start order: what the panel and
    /// `TaskOutput`'s no-id listing may show. A foreground command stays out —
    /// it is a supervision job (timeout promotion, process-group kill, cwd
    /// tracking) and its result belongs to the tool card that ran it.
    pub fn background_infos(&self, tail_chars: usize) -> Vec<JobInfo> {
        self.list()
            .iter()
            .filter(|j| j.background())
            .map(|j| j.info(tail_chars))
            .collect()
    }

    /// Detaches a job from its foreground waiter and persists the new state
    /// immediately. The record written at start says foreground; if the app
    /// dies before the job finishes, a restored session would otherwise hide a
    /// task that is still running.
    pub fn detach_job(&self, job: &Job) -> bool {
        if !job.detach() {
            return false;
        }
        self.persist(job);
        true
    }

    /// Reports a terminal state exactly once and persists it. Returns whether
    /// the owner wake fired.
    pub fn finish(&self, job: &Job, status: JobStatus) -> bool {
        let wake = job.settle(status);
        self.persist(job);
        let observers = self.observers.lock().map(|g| g.clone()).unwrap_or_default();
        for observer in observers {
            observer(JobSignal::Changed { id: job.id.clone() });
        }
        if wake {
            job.fire_wake();
        }
        wake
    }

    /// Kills every running job of `owner` (a subagent's jobs die with it).
    pub fn kill_owner(&self, owner: &str) {
        for job in self.list() {
            if job.owner == owner && job.is_running() {
                job.kill();
            }
        }
    }

    pub fn kill_all(&self) {
        for job in self.list() {
            if job.is_running() {
                job.kill();
            }
        }
    }

    fn write_highwater(&self) {
        if let Some(dir) = &self.dir {
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::write(
                dir.join(HIGH_WATER),
                self.next.load(Ordering::SeqCst).to_string(),
            );
        }
    }

    fn persist(&self, job: &Job) {
        let Some(dir) = &self.dir else {
            return;
        };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let path = dir.join(format!("{}.json", job.id));
        let _ = write_json(&path, &job.record());
    }
}

/// Writes JSON through a sibling temp file + rename: a crash mid-write must
/// not leave a half record the loader then reports as corrupt.
fn write_json(path: &Path, value: &impl serde::Serialize) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(value).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)
}
