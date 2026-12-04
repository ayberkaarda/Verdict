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
