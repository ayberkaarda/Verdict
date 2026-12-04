//! Starting the sidecar inside OS-level containment.
//!
//! - Windows: a kill-on-close Job Object (unnamed, non-inheritable handle held only by the shell);
//!   the sidecar is created suspended with an explicit handle-inheritance list that contains only
//!   its stdio pipe ends, assigned to the job and then resumed.
//! - Linux: the sidecar runs in its own process group with `PR_SET_PDEATHSIG`, armed before
//!   `exec` and followed by a parent-PID recheck. The shell kills only that group.

use std::ffi::OsString;
use std::path::PathBuf;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::{ContainedChild, spawn_contained};
#[cfg(windows)]
pub use windows::{ContainedChild, spawn_contained};

/// The program the supervisor starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarCommand {
    /// Absolute path of the executable.
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: Option<PathBuf>,
}

/// Finds `name` on `PATH` (with `.exe` on Windows). Relative `PATH` entries are skipped.
#[must_use]
pub fn find_on_path(name: &str) -> Option<PathBuf> {
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&file))
        .find(|candidate| candidate.is_file())
}
