use super::*;

/// The user's shell, falling back to the macOS default.
pub(super) fn shell_path() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
        .unwrap_or_else(|| "/bin/zsh".to_string())
}

/// Everything one PTY session is made of, before it gets an id.
pub(super) struct ShellSpawn {
    pub(super) master: Box<dyn MasterPty + Send>,
    pub(super) writer: Box<dyn Write + Send>,
    pub(super) reader: Box<dyn Read + Send>,
    pub(super) child: Box<dyn Child + Send + Sync>,
    pub(super) title: String,
}

/// Allocate the PTY and start the shell on it.
///
/// Split out of `TermManager::open` so the PTY itself can be exercised without
/// a window (`cargo test --lib term::`): that is where the platform risk lives
/// (a login shell, the controlling terminal, the cwd), not in the bookkeeping.
pub(super) fn spawn_shell(
    shell: &str,
    root: &str,
    cols: u16,
    rows: u16,
) -> Result<ShellSpawn, String> {
    let cwd = Path::new(root);
    if !cwd.is_dir() {
        return Err(format!("TERM_CWD: not a directory: {root}"));
    }
    let (cols, rows) = clamp_size(cols, rows);

    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("TERM_OPENPTY: {e}"))?;

    let mut cmd = CommandBuilder::new(shell);
    // A login shell sources .zprofile / .bash_profile, which is where Homebrew
    // and version managers put PATH on macOS. Terminal.app does the same.
    cmd.arg("-l");
    cmd.cwd(cwd);
    // Forward the app's own environment explicitly: the shell must see the same
    // LANG / PATH the app was started with, regardless of what the PTY crate
    // decided to inherit.
    for (key, value) in std::env::vars_os() {
        cmd.env(key, value);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("TERM_SPAWN: {e}"))?;
    // The slave must close in the parent, otherwise the master never reports EOF
    // when the shell exits.
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("TERM_READER: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("TERM_WRITER: {e}"))?;
    let title = Path::new(shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("shell")
        .to_string();

    Ok(ShellSpawn {
        master: pair.master,
        writer,
        reader,
        child,
        title,
    })
}

/// Keep the PTY size sane: a bogus grid makes the kernel or the shell reject
/// the ioctl, and 0×0 makes curses programs divide by zero.
pub(super) fn clamp_size(cols: u16, rows: u16) -> (u16, u16) {
    (
        cols.clamp(MIN_COLS, MAX_COLS),
        rows.clamp(MIN_ROWS, MAX_ROWS),
    )
}
