use super::*;

pub(super) fn checkpoint_for(
    handle: &ClientHandle,
    params: &Value,
    session: &Arc<Session>,
) -> Result<checkpoint::Checkpoint, RpcError> {
    let manager = handle.app.state::<RemoteManager>();
    let checkpoint = match params.get("checkpointId").and_then(Value::as_str) {
        Some(id) => checkpoint::load(&handle.app.state::<AppState>().data_dir(), id)
            .map_err(|e| RpcError::new("NOT_FOUND", e))?,
        None => manager
            .checkpoint_for(&session.id)
            .ok_or_else(|| RpcError::new("CHECKPOINT_REQUIRED", "no checkpoint for this turn"))?,
    };
    // An id alone is not authority: a checkpoint from another session must not
    // drive this session's diff (rollback already enforces the same rule).
    if checkpoint.live_id != session.id {
        return Err(RpcError::new(
            "BAD_PARAMS",
            "checkpoint belongs to another session",
        ));
    }
    Ok(checkpoint)
}

pub(super) fn git(workdir: &std::path::Path, args: &[&str]) -> Result<String, RpcError> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(workdir)
        .args(args)
        .output()
        .map_err(|e| RpcError::new("INTERNAL", format!("git: {e}")))?;
    if !out.status.success() {
        return Err(RpcError::new(
            "INTERNAL",
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

pub(super) fn diff_files(
    workdir: &std::path::Path,
    data_dir: &std::path::Path,
    cp: &checkpoint::Checkpoint,
) -> Result<(Vec<Value>, Option<String>), RpcError> {
    let (stash, untracked) = checkpoint::diff_base(data_dir, &cp.checkpoint_id)
        .map_err(|e| RpcError::new("NOT_FOUND", e))?;
    let base = stash.clone().unwrap_or_else(|| "HEAD".to_string());
    let numstat = git(workdir, &["diff", "--numstat", &base])?;
    let status = git(workdir, &["diff", "--name-status", &base])?;
    let mut out = Vec::new();
    let counts = numstat
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let add = parts.next()?;
            let del = parts.next()?;
            let path = parts.next()?;
            Some((
                path.to_string(),
                (
                    add.parse::<u64>().unwrap_or(0),
                    del.parse::<u64>().unwrap_or(0),
                ),
            ))
        })
        .collect::<std::collections::HashMap<String, (u64, u64)>>();
    for line in status.lines() {
        let mut parts = line.split('\t');
        let code = parts.next().unwrap_or("");
        let path = parts.next().unwrap_or("").to_string();
        if path.is_empty() {
            continue;
        }
        let kind = match code.chars().next().unwrap_or('M') {
            'A' => "added",
            'D' => "deleted",
            'R' => "renamed",
            _ => "modified",
        };
        let (additions, deletions) = counts.get(&path).copied().unwrap_or((0, 0));
        out.push(json!({
            "path": path,
            "status": kind,
            "additions": additions,
            "deletions": deletions,
        }));
    }
    for path in untracked {
        if !out
            .iter()
            .any(|f| f.get("path").and_then(Value::as_str) == Some(path.as_str()))
        {
            out.push(json!({
                "path": path,
                "status": "added",
                "additions": 0,
                "deletions": 0,
            }));
        }
    }
    out.sort_by(|a, b| {
        a.get("path")
            .and_then(Value::as_str)
            .cmp(&b.get("path").and_then(Value::as_str))
    });
    Ok((out, stash))
}

pub(super) fn diff_file(
    workdir: &std::path::Path,
    data_dir: &std::path::Path,
    cp: &checkpoint::Checkpoint,
    path: &str,
) -> Result<(String, bool), RpcError> {
    let (stash, _) = checkpoint::diff_base(data_dir, &cp.checkpoint_id)
        .map_err(|e| RpcError::new("NOT_FOUND", e))?;
    let base = stash.unwrap_or_else(|| "HEAD".to_string());
    let patch = git(workdir, &["diff", &base, "--", path])?;
    const LIMIT: usize = 2 << 20;
    if patch.len() <= LIMIT {
        return Ok((patch, false));
    }
    let end = (0..=LIMIT)
        .rev()
        .find(|i| patch.is_char_boundary(*i))
        .unwrap_or(0);
    Ok((format!("{}…[truncated]", &patch[..end]), true))
}
