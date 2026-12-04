//! Helpers shared by the shell's tests.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::process::find_on_path;

/// The host `node`, which runs the fixture sidecar.
pub fn node() -> PathBuf {
    find_on_path("node").expect("the sidecar tests need `node` on PATH")
}

/// A file under `tests/fixtures`.
pub fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

/// Watches a process so a test can check that it is gone, robust against PID reuse on Windows
/// (a handle is held) and treating zombies as gone on Linux.
pub struct ProcessWatch {
    pid: u32,
    #[cfg(windows)]
    handle: std::os::windows::io::OwnedHandle,
}

impl ProcessWatch {
    pub fn new(pid: u32) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::io::{FromRawHandle, RawHandle};
            use windows_sys::Win32::System::Threading::{
                OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            };
            // SAFETY: plain OpenProcess call; the result is checked.
            let handle = unsafe {
                OpenProcess(
                    PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                    0,
                    pid,
                )
            };
            assert!(!handle.is_null(), "process {pid} is not running");
            Self {
                pid,
                // SAFETY: fresh handle owned from here on.
                handle: unsafe {
                    std::os::windows::io::OwnedHandle::from_raw_handle(handle as RawHandle)
                },
            }
        }
        #[cfg(not(windows))]
        {
            Self { pid }
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn is_gone(&self) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
            use windows_sys::Win32::System::Threading::WaitForSingleObject;
            // SAFETY: valid handle; does not block.
            unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) == WAIT_OBJECT_0 }
        }
        #[cfg(not(windows))]
        {
            match std::fs::read_to_string(format!("/proc/{}/stat", self.pid)) {
                Err(_) => true,
                Ok(stat) => stat
                    .rsplit_once(") ")
                    .is_some_and(|(_, rest)| rest.starts_with('Z') || rest.starts_with('X')),
            }
        }
    }

    /// Waits up to `timeout` for the process to be gone.
    pub fn wait_gone(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if self.is_gone() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// How long a helper process (a re-run of the test binary standing in for the shell or the
/// sidecar) waits to be killed by its parent test before it exits on its own. Bounds the life
/// of a helper whose parent test died before it could clean up.
pub const HELPER_LIFETIME: Duration = Duration::from_secs(120);

/// Parks a helper process until its parent test kills it, for at most [`HELPER_LIFETIME`].
pub fn park_helper() {
    std::thread::sleep(HELPER_LIFETIME);
}

/// A child process that is killed and reaped when dropped, also when the test panics.
pub struct KillOnDrop(pub std::process::Child);

impl KillOnDrop {
    pub fn spawn(command: &mut std::process::Command) -> Self {
        Self(command.spawn().expect("failed to start a test process"))
    }

    /// Whether the process is still running.
    pub fn is_running(&mut self) -> bool {
        self.0.try_wait().expect("try_wait failed").is_none()
    }
}

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The parent of this test process (normally `cargo`), watched by handle on Windows.
pub fn parent_process() -> ProcessWatch {
    #[cfg(unix)]
    {
        // SAFETY: plain syscall.
        let parent = unsafe { libc::getppid() };
        ProcessWatch::new(u32::try_from(parent).expect("valid parent PID"))
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        };
        let own = std::process::id();
        // SAFETY: plain call; the snapshot handle is closed below.
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        assert_ne!(snapshot, INVALID_HANDLE_VALUE, "no process snapshot");
        // SAFETY: an all-zero entry with `dwSize` set is a valid in/out value.
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = u32::try_from(std::mem::size_of::<PROCESSENTRY32W>()).unwrap();
        let mut parent = None;
        // SAFETY: valid snapshot handle and entry pointer.
        let mut more = unsafe { Process32FirstW(snapshot, &raw mut entry) } != 0;
        while more {
            if entry.th32ProcessID == own {
                parent = Some(entry.th32ParentProcessID);
                break;
            }
            // SAFETY: as above.
            more = unsafe { Process32NextW(snapshot, &raw mut entry) } != 0;
        }
        // SAFETY: the snapshot handle is owned here.
        unsafe { CloseHandle(snapshot) };
        ProcessWatch::new(parent.expect("this process is in the snapshot"))
    }
}
