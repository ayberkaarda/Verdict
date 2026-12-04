//! Windows containment: a kill-on-close Job Object per sidecar instance.

use std::ffi::{OsStr, c_void};
use std::fs::File;
use std::io;
use std::iter;
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null, null_mut};
use std::sync::Mutex;

use windows_sys::Win32::Foundation::{
    HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, INFINITE,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};

use super::SidecarCommand;

/// Exit code used when the shell terminates a sidecar or its job.
const TERMINATED_EXIT_CODE: u32 = 0xC0DE_0001;

/// A sidecar process running in its own kill-on-close job.
///
/// Dropping it closes the only handle to the job, which terminates every process in it.
pub struct ContainedChild {
    pid: u32,
    job: OwnedHandle,
    process: OwnedHandle,
    stdio: Mutex<Stdio>,
}

#[derive(Default)]
struct Stdio {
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

    /// Blocks until the sidecar exits and returns its exit code.
    ///
    /// # Errors
    ///
    /// Returns the OS error if waiting fails.
    pub fn wait_exit(&self) -> io::Result<Option<i32>> {
        let handle = raw(&self.process);
        // SAFETY: `handle` is a valid process handle owned by `self`.
        if unsafe { WaitForSingleObject(handle, INFINITE) } != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code = 0u32;
        // SAFETY: as above; `code` is a valid out pointer.
        if unsafe { GetExitCodeProcess(handle, &raw mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Some(code.cast_signed()))
    }

    /// Terminates every process in the sidecar's job.
    ///
    /// # Errors
    ///
    /// Returns the OS error if the job cannot be terminated.
    pub fn kill_contained(&self) -> io::Result<()> {
        // SAFETY: the job handle is valid and owned by `self`.
        if unsafe { TerminateJobObject(raw(&self.job), TERMINATED_EXIT_CODE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Releases the exited process. Nothing to do on Windows: handles close on drop.
    ///
    /// # Errors
    ///
    /// Never fails on Windows.
    pub fn reap(&self) -> io::Result<()> {
        Ok(())
    }
}

/// Starts `command` suspended, assigns it to a new kill-on-close job and resumes it.
///
/// # Errors
///
/// Returns the OS error of any step. If the process cannot be assigned to the job, it is
/// terminated before it ever runs.
pub fn spawn_contained(command: &SidecarCommand) -> io::Result<ContainedChild> {
    spawn_contained_with(command, |job, process| {
        // SAFETY: both handles are valid for the duration of the call.
        if unsafe { AssignProcessToJobObject(job, process) } == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    })
}

fn spawn_contained_with(
    command: &SidecarCommand,
    assign: impl FnOnce(HANDLE, HANDLE) -> io::Result<()>,
) -> io::Result<ContainedChild> {
    let job = create_kill_on_close_job()?;

    // Parent ends stay non-inheritable; only the child ends are marked inheritable, and the
    // handle list below restricts inheritance to exactly those three.
    let (child_stdin, parent_stdin) = pipe()?;
    let (parent_stdout, child_stdout) = pipe()?;
    let (parent_stderr, child_stderr) = pipe()?;
    let inherited = [raw(&child_stdin), raw(&child_stdout), raw(&child_stderr)];
    for handle in inherited {
        // SAFETY: `handle` is a valid pipe handle owned by this function.
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }

    let attributes = HandleListAttribute::new(&inherited)?;
    // SAFETY: an all-zero STARTUPINFOEXW is a valid starting value.
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = u32::try_from(size_of::<STARTUPINFOEXW>()).expect("small struct");
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inherited[0];
    startup.StartupInfo.hStdOutput = inherited[1];
    startup.StartupInfo.hStdError = inherited[2];
    startup.lpAttributeList = attributes.as_ptr();

    let application = wide_nul(command.program.as_os_str());
    let mut command_line = command_line(command);
    let cwd = command.cwd.as_ref().map(|cwd| wide_nul(cwd.as_os_str()));
    // SAFETY: an all-zero PROCESS_INFORMATION is a valid out value.
    let mut info: PROCESS_INFORMATION = unsafe { zeroed() };

    // SAFETY: every pointer is valid for the call; the attribute list and the handle array it
    // references outlive it.
    let created = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED
                | EXTENDED_STARTUPINFO_PRESENT
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_NO_WINDOW,
            null(),
            cwd.as_ref().map_or(null(), |cwd| cwd.as_ptr()),
            (&raw const startup).cast(),
            &raw mut info,
        )
    };
    let error = io::Error::last_os_error();
    drop(attributes);
    // The child ends belong to the child now (or to nobody, on failure).
    drop((child_stdin, child_stdout, child_stderr));
    if created == 0 {
        return Err(error);
    }
    // SAFETY: CreateProcessW returned fresh handles that this function now owns.
    let (process, thread) = unsafe {
        (
            OwnedHandle::from_raw_handle(info.hProcess as RawHandle),
            OwnedHandle::from_raw_handle(info.hThread as RawHandle),
        )
    };

    if let Err(error) = assign(raw(&job), raw(&process)) {
        // The process never ran: terminate it while it is still suspended.
        // SAFETY: `process` is a valid handle with terminate access.
        unsafe {
            TerminateProcess(raw(&process), TERMINATED_EXIT_CODE);
            WaitForSingleObject(raw(&process), 5_000);
        }
        return Err(error);
    }

    // SAFETY: `thread` is the primary thread handle returned by CreateProcessW.
    if unsafe { ResumeThread(raw(&thread)) } == u32::MAX {
        let error = io::Error::last_os_error();
        // SAFETY: the job handle is valid.
        unsafe { TerminateJobObject(raw(&job), TERMINATED_EXIT_CODE) };
        return Err(error);
    }

    Ok(ContainedChild {
        pid: info.dwProcessId,
        job,
        process,
        stdio: Mutex::new(Stdio {
            stdin: Some(File::from(parent_stdin)),
            stdout: Some(File::from(parent_stdout)),
            stderr: Some(File::from(parent_stderr)),
        }),
    })
}

fn raw(handle: &OwnedHandle) -> HANDLE {
    handle.as_raw_handle()
}

/// An unnamed job (non-inheritable handle) that kills its processes when its last handle closes.
fn create_kill_on_close_job() -> io::Result<OwnedHandle> {
    // SAFETY: null attributes give a non-inheritable handle; a null name gives an unnamed job.
    let handle = unsafe { CreateJobObjectW(null(), null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `handle` is a fresh job handle owned from here on.
    let job = unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) };
    // SAFETY: an all-zero limit structure is valid; only the kill-on-close flag is set, so
    // breakaway stays disallowed.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `limits` matches the information class and outlives the call.
    let ok = unsafe {
        SetInformationJobObject(
            raw(&job),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast::<c_void>(),
            u32::try_from(size_of_val(&limits)).expect("small struct"),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

/// An anonymous pipe with two non-inheritable ends: `(read, write)`.
fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read: HANDLE = null_mut();
    let mut write: HANDLE = null_mut();
    // SAFETY: valid out pointers; null attributes make both ends non-inheritable.
    if unsafe { CreatePipe(&raw mut read, &raw mut write, null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreatePipe returned two fresh handles that are owned from here on.
    unsafe {
        Ok((
            OwnedHandle::from_raw_handle(read as RawHandle),
            OwnedHandle::from_raw_handle(write as RawHandle),
        ))
    }
}

/// A `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` attribute list.
struct HandleListAttribute<'a> {
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
    _buffer: Vec<usize>,
    _handles: &'a [HANDLE],
}

impl<'a> HandleListAttribute<'a> {
    fn new(handles: &'a [HANDLE]) -> io::Result<Self> {
        let mut size = 0usize;
        // SAFETY: the first call only queries the required size (it fails by design).
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &raw mut size) };
        let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list: LPPROC_THREAD_ATTRIBUTE_LIST = buffer.as_mut_ptr().cast();
        // SAFETY: `buffer` is at least `size` bytes and suitably aligned; its heap allocation
        // does not move while `Self` owns it.
        if unsafe { InitializeProcThreadAttributeList(list, 1, 0, &raw mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let attribute = Self {
            list,
            _buffer: buffer,
            _handles: handles,
        };
        // SAFETY: the list is initialised; `handles` outlives the attribute list (lifetime 'a).
        let ok = unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null(),
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(attribute)
    }

    fn as_ptr(&self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.list
    }
}

impl Drop for HandleListAttribute<'_> {
    fn drop(&mut self) {
        // SAFETY: the list was initialised in `new`.
        unsafe { DeleteProcThreadAttributeList(self.list) };
    }
}

fn wide_nul(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(iter::once(0)).collect()
}

/// Builds a command line that `CommandLineToArgvW` (and the C runtime) splits back into the
/// program and the exact arguments.
fn command_line(command: &SidecarCommand) -> Vec<u16> {
    let mut line = Vec::new();
    append_quoted(&mut line, command.program.as_os_str(), true);
    for arg in &command.args {
        line.push(u16::from(b' '));
        append_quoted(&mut line, arg, false);
    }
    line.push(0);
    line
}

fn append_quoted(line: &mut Vec<u16>, arg: &OsStr, force: bool) {
    const QUOTE: u16 = b'"' as u16;
    const BACKSLASH: u16 = b'\\' as u16;
    let wide: Vec<u16> = arg.encode_wide().collect();
    let needs_quotes = force
        || wide.is_empty()
        || wide
            .iter()
            .any(|&unit| matches!(unit, 0x20 | 0x09 | 0x0A | 0x0B | QUOTE));
    if !needs_quotes {
        line.extend_from_slice(&wide);
        return;
    }
    line.push(QUOTE);
    let mut backslashes = 0usize;
    for unit in wide {
        if unit == BACKSLASH {
            backslashes += 1;
        } else {
            if unit == QUOTE {
                // Escape the preceding backslashes and the quote itself.
                line.extend(iter::repeat_n(BACKSLASH, backslashes + 1));
            }
            backslashes = 0;
        }
        line.push(unit);
    }
    // Backslashes before the closing quote must be doubled.
    line.extend(iter::repeat_n(BACKSLASH, backslashes));
    line.push(QUOTE);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{DUPLICATE_SAME_ACCESS, DuplicateHandle};
    use windows_sys::Win32::System::JobObjects::IsProcessInJob;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    use crate::test_support::{fixture, node};

    fn cmd_exe() -> PathBuf {
        PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot is set"))
            .join("System32")
            .join("cmd.exe")
    }

    fn line_of(args: &[&str]) -> String {
        let command = SidecarCommand {
            program: PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
            args: args.iter().map(Into::into).collect(),
            cwd: None,
        };
        let mut line = command_line(&command);
        line.pop();
        String::from_utf16(&line).unwrap()
    }

    #[test]
    fn quotes_arguments_for_command_line_to_argv() {
        assert_eq!(
            line_of(&["main.js", "engine", "--stdio"]),
            r#""C:\Program Files\nodejs\node.exe" main.js engine --stdio"#
        );
        assert_eq!(
            line_of(&[
                r"C:\a b\x.js",
                "",
                r#"say "hi""#,
                r"trail\",
                r"dir with space\"
            ]),
            r#""C:\Program Files\nodejs\node.exe" "C:\a b\x.js" "" "say \"hi\"" trail\ "dir with space\\""#
        );
    }

    #[test]
    fn runs_the_child_inside_the_job_with_piped_stdio() {
        let child = spawn_contained(&SidecarCommand {
            program: cmd_exe(),
            args: vec!["/d".into(), "/c".into(), "echo contained".into()],
            cwd: None,
        })
        .unwrap();
        let mut in_job = 0;
        // SAFETY: both handles are valid.
        assert_ne!(
            unsafe { IsProcessInJob(raw(&child.process), raw(&child.job), &raw mut in_job) },
            0
        );
        assert_ne!(in_job, 0, "the sidecar runs inside its job");

        let mut output = String::new();
        child
            .take_stdout()
            .unwrap()
            .read_to_string(&mut output)
            .unwrap();
        assert_eq!(output.trim(), "contained");
        assert_eq!(child.wait_exit().unwrap(), Some(0));
    }

    #[test]
    fn a_job_assignment_failure_terminates_the_suspended_child() {
        let marker = std::env::temp_dir().join(format!("verdict-assign-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let mut observed: HANDLE = null_mut();

        let result = spawn_contained_with(
            &SidecarCommand {
                program: cmd_exe(),
                args: vec![
                    "/d".into(),
                    "/c".into(),
                    format!("echo ran> \"{}\"", marker.display()).into(),
                ],
                cwd: None,
            },
            |_, process| {
                // Keep a handle so the test can observe the process after the failure.
                // SAFETY: duplicating a valid process handle into this process.
                unsafe {
                    DuplicateHandle(
                        GetCurrentProcess(),
                        process,
                        GetCurrentProcess(),
                        &raw mut observed,
                        0,
                        0,
                        DUPLICATE_SAME_ACCESS,
                    );
                }
                Err(io::Error::other("simulated assignment failure"))
            },
        );

        assert_eq!(
            result.err().map(|error| error.to_string()),
            Some("simulated assignment failure".into())
        );
        assert!(!observed.is_null());
        // SAFETY: `observed` is a handle duplicated above and owned by the test.
        let observed = unsafe { OwnedHandle::from_raw_handle(observed as RawHandle) };
        // SAFETY: valid handle; waits at most 5 s.
        assert_eq!(
            unsafe { WaitForSingleObject(raw(&observed), 5_000) },
            WAIT_OBJECT_0
        );
        let mut code = 0u32;
        // SAFETY: valid handle and out pointer.
        unsafe { GetExitCodeProcess(raw(&observed), &raw mut code) };
        assert_eq!(code, TERMINATED_EXIT_CODE);
        assert!(!marker.exists(), "the suspended child never ran");
    }

    const HELPER_ENV: &str = "VERDICT_JOB_TEST_PIDS";

    /// Stands in for the shell: starts the fixture sidecar in a job, has it spawn a child and a
    /// grandchild, writes the three PIDs to a file and waits to be killed. Runs only when started
    /// by `killing_the_shell_terminates_the_sidecar_and_its_descendants`.
    #[test]
    #[ignore = "helper process for the Job Object test"]
    fn job_object_helper_shell() {
        let Some(out) = std::env::var_os(HELPER_ENV) else {
            return;
        };
        let child = spawn_contained(&SidecarCommand {
            program: node(),
            args: vec![fixture("sidecar.mjs").into_os_string()],
            cwd: None,
        })
        .unwrap();
        let mut stdin = child.take_stdin().unwrap();
        std::io::Write::write_all(
            &mut stdin,
            b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"fixture.spawnTree\"}\n",
        )
        .unwrap();
        let mut reader = crate::ndjson::BoundedLineReader::new(child.take_stdout().unwrap());
        let Some(crate::ndjson::Frame::Line(reply)) = reader.next_frame().unwrap() else {
            panic!("no reply from the fixture");
        };
        let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
        std::fs::write(&out, reply["result"].to_string()).unwrap();
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    fn open_process(pid: u32) -> OwnedHandle {
        // SAFETY: plain OpenProcess call; the result is checked.
        let handle = unsafe {
            OpenProcess(
                PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                pid,
            )
        };
        assert!(!handle.is_null(), "process {pid} is not running");
        // SAFETY: fresh handle owned from here on.
        unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) }
    }

    #[test]
    fn killing_the_shell_terminates_the_sidecar_and_its_descendants() {
        let out = std::env::temp_dir().join(format!("verdict-job-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&out);
        let mut shell = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "process::windows::tests::job_object_helper_shell",
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HELPER_ENV, &out)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(60);
        let pids: serde_json::Value = loop {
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

        // Hold handles before the kill, so a reused PID cannot fake the result.
        let tree: Vec<(String, OwnedHandle)> = ["sidecar", "child", "grandchild"]
            .iter()
            .map(|role| {
                let pid = u32::try_from(pids[role].as_u64().unwrap()).unwrap();
                ((*role).to_owned(), open_process(pid))
            })
            .collect();
        for (role, handle) in &tree {
            // SAFETY: valid handle.
            assert_ne!(
                unsafe { WaitForSingleObject(raw(handle), 0) },
                WAIT_OBJECT_0,
                "{role} is alive before the kill"
            );
        }

        shell.kill().unwrap();
        shell.wait().unwrap();

        for (role, handle) in &tree {
            // SAFETY: valid handle; waits at most 10 s.
            assert_eq!(
                unsafe { WaitForSingleObject(raw(handle), 10_000) },
                WAIT_OBJECT_0,
                "{role} survived the shell"
            );
        }
    }
}
