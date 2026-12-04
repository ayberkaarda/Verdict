//! Linux containment: the sidecar's own process group plus `PR_SET_PDEATHSIG`.
//!
//! The sidecar must be spawned from a thread that lives as long as the app, because the death
//! signal fires when the parent *thread* exits. The supervisor thread does this.

use std::fs::File;
use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, PoisonError};

use super::SidecarCommand;

/// A sidecar process that leads its own process group.
pub struct ContainedChild {
    pid: u32,
    state: Mutex<State>,
    stdio: Mutex<Pipes>,
}

struct State {
    child: Child,
    reaped: bool,
}

#[derive(Default)]
struct Pipes {
    stdin: Option<File>,
    stdout: Option<File>,
    stderr: Option<File>,
}

impl ContainedChild {
    #[must_use]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// The write end of the sidecar's stdin.
    pub fn take_stdin(&self) -> Option<File> {
        self.stdio.lock().ok()?.stdin.take()
    }

    /// The read end of the sidecar's stdout.
    pub fn take_stdout(&self) -> Option<File> {
        self.stdio.lock().ok()?.stdout.take()
    }

    /// The read end of the sidecar's stderr.
    pub fn take_stderr(&self) -> Option<File> {
        self.stdio.lock().ok()?.stderr.take()
    }

    /// Blocks until the sidecar exits, without reaping it (`waitid` with `WNOWAIT`), so its
    /// process group ID cannot be reused before [`Self::kill_contained`] runs.
    ///
    /// # Errors
    ///
    /// Returns the OS error if waiting fails.
    pub fn wait_exit(&self) -> io::Result<Option<i32>> {
        let pid = libc::id_t::from(self.pid);
        loop {
            // SAFETY: an all-zero siginfo_t is a valid out value.
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            // SAFETY: valid out pointer; WNOWAIT leaves the child waitable.
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid,
                    &raw mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            };
            if result == 0 {
                // SAFETY: waitid filled `info` for an exited child.
                let status = unsafe { info.si_status() };
                return Ok((info.si_code == libc::CLD_EXITED).then_some(status));
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }

    /// Kills the sidecar's process group (and only that group). A no-op once reaped.
    ///
    /// # Errors
    ///
    /// Returns the OS error, except "no such process" (the group is already gone).
    pub fn kill_contained(&self) -> io::Result<()> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.reaped {
            return Ok(());
        }
        let group = libc::pid_t::try_from(self.pid).map_err(io::Error::other)?;
        // SAFETY: plain syscall. The leader is not reaped yet, so the group ID is still ours.
        if unsafe { libc::killpg(group, libc::SIGKILL) } != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        }
        Ok(())
    }

    /// Reaps the exited sidecar. Call after [`Self::kill_contained`].
    ///
    /// # Errors
    ///
    /// Returns the OS error if reaping fails.
    pub fn reap(&self) -> io::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if !state.reaped {
            state.child.wait()?;
            state.reaped = true;
        }
        Ok(())
    }
}

impl Drop for ContainedChild {
    fn drop(&mut self) {
        let _ = self.kill_contained();
        let _ = self.reap();
    }
}

/// Starts `command` in a new process group with `PR_SET_PDEATHSIG(SIGKILL)`.
///
/// # Errors
///
/// Returns the OS error if the process cannot be started.
pub fn spawn_contained(command: &SidecarCommand) -> io::Result<ContainedChild> {
    let parent = libc::pid_t::try_from(std::process::id()).map_err(io::Error::other)?;
    let mut builder = Command::new(&command.program);
    builder
        .args(&command.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    if let Some(cwd) = &command.cwd {
        builder.current_dir(cwd);
    }
    // SAFETY: the closure only makes async-signal-safe calls (prctl, getppid, _exit).
    unsafe {
        builder.pre_exec(move || {
            #[cfg(target_os = "linux")]
            {
                let signal = libc::c_ulong::try_from(libc::SIGKILL).unwrap_or(9);
                if libc::prctl(libc::PR_SET_PDEATHSIG, signal, 0, 0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            // The shell may have died before the death signal was armed.
            if libc::getppid() != parent {
                libc::_exit(1);
            }
            Ok(())
        });
    }
    let mut child = builder.spawn()?;
    let pipes = Pipes {
        stdin: child
            .stdin
            .take()
            .map(|pipe| File::from(OwnedFd::from(pipe))),
        stdout: child
            .stdout
            .take()
            .map(|pipe| File::from(OwnedFd::from(pipe))),
        stderr: child
            .stderr
            .take()
            .map(|pipe| File::from(OwnedFd::from(pipe))),
    };
    Ok(ContainedChild {
        pid: child.id(),
        state: Mutex::new(State {
            child,
            reaped: false,
        }),
        stdio: Mutex::new(pipes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::time::{Duration, Instant};

    use serde_json::Value;

    use crate::test_support::{fixture, node};

    /// Whether `pid` is gone (absent or a zombie waiting for init).
    fn gone(pid: u32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Err(_) => true,
            Ok(stat) => stat
                .rsplit_once(") ")
                .is_some_and(|(_, rest)| rest.starts_with('Z') || rest.starts_with('X')),
        }
    }

    fn wait_gone(pid: u32, what: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gone(pid) {
            assert!(Instant::now() < deadline, "{what} ({pid}) survived");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn pgid(pid: u32) -> i32 {
        // SAFETY: plain syscall.
        unsafe { libc::getpgid(libc::pid_t::try_from(pid).unwrap()) }
    }

    fn spawn_tree(child: &ContainedChild) -> Value {
        let mut stdin = child.take_stdin().unwrap();
        stdin
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"fixture.spawnTree\"}\n")
            .unwrap();
        let mut reply = String::new();
        BufReader::new(child.take_stdout().unwrap())
            .read_line(&mut reply)
            .unwrap();
        // Keep stdin open: end of stdin shuts the fixture down.
        std::mem::forget(stdin);
        serde_json::from_str::<Value>(&reply).unwrap()["result"].clone()
    }

    fn fixture_command() -> SidecarCommand {
        SidecarCommand {
            program: node(),
            args: vec![fixture("sidecar.mjs").into_os_string()],
            cwd: None,
        }
    }

    #[test]
    fn the_sidecar_leads_its_own_group_and_killing_it_removes_the_group() {
        let child = spawn_contained(&fixture_command()).unwrap();
        let tree = spawn_tree(&child);
        let pid = |role: &str| u32::try_from(tree[role].as_u64().unwrap()).unwrap();
        let sidecar = pid("sidecar");
        assert_eq!(sidecar, child.pid());
        let group = i32::try_from(sidecar).unwrap();
        assert_eq!(pgid(sidecar), group);
        assert_eq!(pgid(pid("child")), group);
        assert_eq!(pgid(pid("grandchild")), group);
        // SAFETY: plain syscall.
        assert_ne!(
            unsafe { libc::getpgid(0) },
            group,
            "the shell is outside the group"
        );

        // The sidecar dies on its own; the supervisor then kills its group and reaps it.
        // SAFETY: plain syscall on our own child.
        unsafe { libc::kill(group, libc::SIGKILL) };
        child.wait_exit().unwrap();
        child.kill_contained().unwrap();
        child.reap().unwrap();
        wait_gone(pid("child"), "child");
        wait_gone(pid("grandchild"), "grandchild");
    }

    const HELPER_ENV: &str = "VERDICT_PDEATHSIG_TEST_PIDS";

    /// Stands in for the shell; see `killing_the_shell_kills_the_sidecar`.
    #[test]
    #[ignore = "helper process for the PR_SET_PDEATHSIG test"]
    fn pdeathsig_helper_shell() {
        let Some(out) = std::env::var_os(HELPER_ENV) else {
            return;
        };
        let child = spawn_contained(&fixture_command()).unwrap();
        let tree = spawn_tree(&child);
        std::fs::write(&out, tree.to_string()).unwrap();
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    #[test]
    fn killing_the_shell_kills_the_sidecar() {
        let out =
            std::env::temp_dir().join(format!("verdict-pdeathsig-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&out);
        let mut shell = Command::new(std::env::current_exe().unwrap())
            .args([
                "process::unix::tests::pdeathsig_helper_shell",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HELPER_ENV, &out)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        let tree: Value = loop {
            if let Ok(text) = std::fs::read_to_string(&out)
                && let Ok(value) = serde_json::from_str(&text)
            {
                break value;
            }
            assert!(
                Instant::now() < deadline,
                "the helper shell did not start the tree"
            );
            assert!(
                shell.try_wait().unwrap().is_none(),
                "the helper shell exited"
            );
            std::thread::sleep(Duration::from_millis(100));
        };
        let _ = std::fs::remove_file(&out);
        let sidecar = u32::try_from(tree["sidecar"].as_u64().unwrap()).unwrap();
        assert!(!gone(sidecar));

        shell.kill().unwrap();
        shell.wait().unwrap();
        wait_gone(sidecar, "sidecar");

        // The child and grandchild may survive a shell crash (documented limit); clean up.
        let group = i32::try_from(sidecar).unwrap();
        for role in ["child", "grandchild"] {
            let pid = u32::try_from(tree[role].as_u64().unwrap()).unwrap();
            if !gone(pid) && pgid(pid) == group {
                // SAFETY: plain syscall on a process verified to be in the fixture's group.
                unsafe { libc::kill(libc::pid_t::try_from(pid).unwrap(), libc::SIGKILL) };
            }
        }
    }
}
