//! Linux containment: the sidecar's own process group plus `PR_SET_PDEATHSIG`.
//!
//! The sidecar must be spawned from a thread that lives as long as the app, because the death
//! signal fires when the parent *thread* exits. The supervisor thread does this.

use std::fs::File;
use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

use super::SidecarCommand;

/// A sidecar process that leads its own process group.
pub struct ContainedChild {
    pid: u32,
    state: Mutex<State>,
    stdio: Mutex<Pipes>,
    /// Number of `killpg` calls made (for tests).
    signals: AtomicUsize,
}

struct State {
    child: Child,
    reaped: bool,
    /// The child was reaped by someone else (`ECHILD`): its PID and group ID may already belong
    /// to an unrelated process, so the group is never signalled again.
    ownership_lost: bool,
}

/// The error for any cleanup after ownership of the child was lost.
fn ownership_lost_error() -> io::Error {
    io::Error::other(
        "the sidecar was reaped outside the supervisor; its process group is not signalled",
    )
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
            if error.raw_os_error() == Some(libc::ECHILD) {
                // Someone else reaped the child: the IDs are no longer ours.
                self.lose_ownership();
                return Err(error);
            }
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }

    fn lose_ownership(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .ownership_lost = true;
    }

    /// Whether the child was reaped outside the supervisor.
    #[must_use]
    pub fn ownership_lost(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .ownership_lost
    }

    /// Kills the sidecar's process group (and only that group). A no-op once reaped.
    ///
    /// # Errors
    ///
    /// Returns an error without signalling anything once ownership of the child was lost, and
    /// the OS error of `killpg` except "no such process" (the group is already gone).
    pub fn kill_contained(&self) -> io::Result<()> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.ownership_lost {
            return Err(ownership_lost_error());
        }
        if state.reaped {
            return Ok(());
        }
        let group = libc::pid_t::try_from(self.pid).map_err(io::Error::other)?;
        self.signals.fetch_add(1, Ordering::Relaxed);
        // SAFETY: plain syscall. The leader is not reaped yet (we hold the state lock and own
        // the child), so the group ID is still ours.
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
        if state.ownership_lost {
            return Err(ownership_lost_error());
        }
        if !state.reaped {
            match state.child.wait() {
                Ok(_) => state.reaped = true,
                Err(error) => {
                    if error.raw_os_error() == Some(libc::ECHILD) {
                        state.ownership_lost = true;
                    }
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    /// Number of times the group was signalled.
    #[must_use]
    pub fn signals_sent(&self) -> usize {
        self.signals.load(Ordering::Relaxed)
    }
}

impl Drop for ContainedChild {
    fn drop(&mut self) {
        // Both are no-ops (without any signal) once reaped or once ownership was lost.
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
            ownership_lost: false,
        }),
        stdio: Mutex::new(pipes),
        signals: AtomicUsize::new(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::time::{Duration, Instant};

    use serde_json::Value;

    use crate::test_support::{KillOnDrop, fixture, node, park_helper};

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

    /// The fixture in a mode that keeps running after its stdin closes, so only the death
    /// signal (not end of stdin) can stop it when its parent dies.
    fn fixture_surviving_stdin_eof() -> SidecarCommand {
        let mut command = fixture_command();
        command.args.push("--survive-stdin-eof".into());
        command
    }

    #[test]
    fn a_child_reaped_elsewhere_is_never_signalled() {
        let child = spawn_contained(&fixture_command()).unwrap();
        let pid = libc::pid_t::try_from(child.pid()).unwrap();
        // Someone else reaps the child behind the supervisor's back.
        // SAFETY: plain syscalls on our own child.
        unsafe {
            assert_eq!(libc::kill(pid, libc::SIGKILL), 0);
            assert_eq!(libc::waitpid(pid, std::ptr::null_mut(), 0), pid);
        }

        let error = child.wait_exit().unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ECHILD));
        assert!(child.ownership_lost());
        assert!(
            child.kill_contained().is_err(),
            "the lost group is reported, not signalled"
        );
        assert!(child.reap().is_err());
        drop(child.take_stdin());
        let signals = child.signals_sent();
        drop(child);
        assert_eq!(
            signals, 0,
            "no signal was sent to a group that may be reused"
        );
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
    const HELPER_PLAIN_ENV: &str = "VERDICT_PDEATHSIG_TEST_PLAIN";

    /// Stands in for the shell; see `killing_the_shell_kills_the_sidecar`.
    #[test]
    #[ignore = "helper process for the PR_SET_PDEATHSIG test"]
    fn pdeathsig_helper_shell() {
        let Some(out) = std::env::var_os(HELPER_ENV) else {
            return;
        };
        let tree = if std::env::var_os(HELPER_PLAIN_ENV).is_some() {
            // Control: the same fixture in its own group, but without the death signal.
            let mut command = Command::new(node());
            command
                .args(fixture_surviving_stdin_eof().args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .process_group(0);
            let mut plain = command.spawn().unwrap();
            let mut stdin = plain.stdin.take().unwrap();
            stdin
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"fixture.spawnTree\"}\n")
                .unwrap();
            let mut reply = String::new();
            BufReader::new(plain.stdout.take().unwrap())
                .read_line(&mut reply)
                .unwrap();
            std::mem::forget(stdin);
            std::mem::forget(plain);
            serde_json::from_str::<Value>(&reply).unwrap()["result"].clone()
        } else {
            let child = spawn_contained(&fixture_surviving_stdin_eof()).unwrap();
            let tree = spawn_tree(&child);
            std::mem::forget(child);
            tree
        };
        std::fs::write(&out, tree.to_string()).unwrap();
        park_helper();
        // Unreached unless the parent test died without killing this helper: take the fixture
        // tree down with it (the sidecar dies by its death signal when this process exits).
        kill_tree(&tree);
    }

    /// Starts the helper shell, waits for its tree, kills the helper and returns the tree, which
    /// is killed when the returned guard drops (also when the test panics).
    fn run_helper_shell(plain: bool) -> TreeGuard {
        let out = std::env::temp_dir().join(format!(
            "verdict-pdeathsig-{}-{plain}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&out);
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "process::unix::tests::pdeathsig_helper_shell",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HELPER_ENV, &out)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if plain {
            command.env(HELPER_PLAIN_ENV, "1");
        }
        let mut shell = KillOnDrop::spawn(&mut command);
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
            assert!(shell.is_running(), "the helper shell exited");
            std::thread::sleep(Duration::from_millis(100));
        };
        let _ = std::fs::remove_file(&out);
        let tree = TreeGuard(tree);
        assert!(!gone(role_pid(&tree.0, "sidecar")));
        // Killing the helper also closes the sidecar's stdin; the fixture ignores that.
        drop(shell);
        tree
    }

    /// Kills the fixture tree (whatever is left of it in the fixture's group) when dropped.
    struct TreeGuard(Value);

    impl Drop for TreeGuard {
        fn drop(&mut self) {
            kill_tree(&self.0);
        }
    }

    fn role_pid(tree: &Value, role: &str) -> u32 {
        u32::try_from(tree[role].as_u64().unwrap()).unwrap()
    }

    /// Kills every process of the fixture tree that is still in the fixture's group.
    fn kill_tree(tree: &Value) {
        let group = i32::try_from(role_pid(tree, "sidecar")).unwrap();
        for role in ["sidecar", "child", "grandchild"] {
            let pid = role_pid(tree, role);
            if !gone(pid) && pgid(pid) == group {
                // SAFETY: plain syscall on a process of the fixture tree.
                unsafe { libc::kill(libc::pid_t::try_from(pid).unwrap(), libc::SIGKILL) };
            }
        }
    }

    #[test]
    fn killing_the_shell_kills_the_sidecar() {
        let tree = run_helper_shell(false);
        wait_gone(role_pid(&tree.0, "sidecar"), "sidecar");
        // The child and grandchild may survive a shell crash (documented limit); the guard
        // kills them.
    }

    /// Proves the test above is not vacuous: without the death signal the same fixture outlives
    /// its killed parent, even though its stdin was closed.
    #[test]
    fn without_the_death_signal_the_fixture_survives_its_parent() {
        let tree = run_helper_shell(true);
        std::thread::sleep(Duration::from_secs(1));
        let survived = !gone(role_pid(&tree.0, "sidecar"));
        drop(tree);
        assert!(
            survived,
            "the fixture exited on its own when its parent died"
        );
    }
}
