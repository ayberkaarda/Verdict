//! Sidecar supervision: start, restart with back-off, shutdown.
//!
//! One supervisor thread owns the sidecar for the life of the app. It spawns each instance (on
//! Linux the death signal is tied to this thread), waits for it to exit, tears down its
//! containment, and restarts it with back-off. After too many crashes in a short window it stops
//! and reports the error with the (redacted) tail of the sidecar's stderr.
//!
//! A pipe failure is treated like a crash: if the sidecar's stdout closes or a request cannot be
//! written while the process keeps running, the instance's calls are rejected and its containment
//! is killed, which hands the instance to the restart policy.

use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::engine_call::{EngineCallError, ErrorCode, Forwarder};
use crate::ndjson::{BoundedLineReader, Frame};
use crate::process::{ContainedChild, SidecarCommand, spawn_contained};
use crate::redact::redact;
use crate::rpc::{CallError, Disconnect, Limits, Notification, OutboxReceiver, RpcClient, outbox};

/// The engine method sent on app close. It is `internal`, so the renderer can never send it.
pub const SHUTDOWN_METHOD: &str = "engine.shutdown";

/// How much of the sidecar's stderr is kept for error reports.
const STDERR_TAIL_BYTES: usize = 8 * 1024;

/// The longest line of the sidecar's stderr that is forwarded to the shell's own stderr; the
/// rest of a longer line is replaced by [`TRUNCATION_MARKER`]. Whatever collects the shell's
/// output may take time quadratic in the line length (the GitHub Actions runner's secret masker
/// does: a 4 MiB line keeps it busy for hours), so a runaway line never reaches it whole.
const FORWARDED_LINE_BYTES: usize = 4 * 1024;

/// Appended to a forwarded stderr line that was cut at [`FORWARDED_LINE_BYTES`].
const TRUNCATION_MARKER: &[u8] = b" [verdict-shell: line truncated]";

/// The bundled Node runtime, next to the app executable (Tauri `externalBin`).
pub const BUNDLED_NODE: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// The CLI entry point inside the app's resource directory (`scripts/package/stage.mjs` stages
/// the CLI package there with its production `node_modules`).
pub const BUNDLED_CLI_ENTRY: [&str; 3] = ["engine", "dist", "main.js"];

fn is_node_inspector_variable(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_uppercase();
    name == "NODE_OPTIONS" || name.starts_with("NODE_INSPECT")
}

/// Removes inspector settings before the platform launchers can pass the inherited
/// environment to the engine. Called at shell startup, before the supervisor thread starts.
///
/// # Safety
///
/// The shell must still be single-threaded when this changes its process environment.
pub(crate) unsafe fn sanitize_engine_environment() {
    for (name, _) in std::env::vars_os() {
        if is_node_inspector_variable(&name) {
            // SAFETY: the caller guarantees the process is still single-threaded.
            unsafe { std::env::remove_var(name) };
        }
    }
}

/// Restart policy.
#[derive(Debug, Clone)]
pub struct Backoff {
    /// Delay before the first restart; doubled for each further crash in the window.
    pub initial: Duration,
    pub max: Duration,
    /// Crashes within `window` after which the supervisor gives up.
    pub max_crashes: usize,
    pub window: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Self {
            initial: Duration::from_millis(500),
            max: Duration::from_secs(8),
            max_crashes: 3,
            window: Duration::from_secs(60),
        }
    }
}

/// What and how to supervise.
#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    pub command: SidecarCommand,
    pub backoff: Backoff,
    /// How long `engine.shutdown` may take before the sidecar's containment is killed.
    pub shutdown_timeout: Duration,
    /// Bounds of each instance's JSON-RPC client.
    pub limits: Limits,
    /// How long a closed stdout or a failed write may wait for the process to exit on its own
    /// before the instance is torn down.
    pub pipe_failure_grace: Duration,
    /// How long the stderr reader may take to drain after an exit before the tail is published.
    pub stderr_drain: Duration,
}

/// The app's install and data locations the sidecar is resolved from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarPaths {
    /// Directory of the app executable (where Tauri places `externalBin` binaries).
    pub exe_dir: PathBuf,
    /// The app's resource directory.
    pub resource_dir: PathBuf,
    /// The app data directory handed to the engine (`--data-dir`).
    pub data_dir: PathBuf,
}

/// A bundled file the sidecar needs is missing; the app cannot start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingSidecarFile {
    pub what: &'static str,
    pub path: PathBuf,
}

impl std::fmt::Display for MissingSidecarFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "the bundled {} is missing at {}",
            self.what,
            self.path.display()
        )
    }
}

impl std::error::Error for MissingSidecarFile {}

/// The arguments after the CLI entry: `engine --stdio --data-dir <dir>`.
fn engine_args(entry: &Path, data_dir: &Path) -> Vec<OsString> {
    vec![
        entry.as_os_str().to_owned(),
        "engine".into(),
        "--stdio".into(),
        "--data-dir".into(),
        data_dir.as_os_str().to_owned(),
    ]
}

impl SupervisorConfig {
    /// The sidecar of this build: the workspace CLI on the host `node` in debug builds, the
    /// bundled Node and CLI in release builds. Release builds contain no development path.
    ///
    /// # Errors
    ///
    /// In release builds, returns which bundled file is missing.
    pub fn for_build(paths: &SidecarPaths) -> Result<Self, MissingSidecarFile> {
        #[cfg(debug_assertions)]
        {
            Ok(Self::development(&paths.data_dir))
        }
        #[cfg(not(debug_assertions))]
        {
            Self::bundled(paths)
        }
    }

    /// Development: the host `node` runs the workspace build of the CLI
    /// (`packages/cli/dist/main.js engine --stdio --data-dir <dir>`), resolved relative to the
    /// workspace root. Only compiled into debug builds.
    #[cfg(debug_assertions)]
    #[must_use]
    pub fn development(data_dir: &Path) -> Self {
        let workspace = workspace_root();
        let node = crate::process::find_on_path("node").unwrap_or_else(|| PathBuf::from("node"));
        let entry = workspace
            .join("packages")
            .join("cli")
            .join("dist")
            .join("main.js");
        Self::new(SidecarCommand {
            program: node,
            args: engine_args(&entry, data_dir),
            cwd: Some(workspace),
        })
    }

    /// Packaged app: `<exe_dir>/node <resource_dir>/engine/dist/main.js engine --stdio --data-dir`.
    /// Never falls back to anything on the host.
    ///
    /// # Errors
    ///
    /// Returns which bundled file is missing.
    pub fn bundled(paths: &SidecarPaths) -> Result<Self, MissingSidecarFile> {
        let node = paths.exe_dir.join(BUNDLED_NODE);
        let entry = BUNDLED_CLI_ENTRY
            .iter()
            .fold(paths.resource_dir.clone(), |path, part| path.join(part));
        for (what, path) in [("Node runtime", &node), ("engine entry point", &entry)] {
            if !path.is_absolute() || !path.is_file() {
                return Err(MissingSidecarFile {
                    what,
                    path: path.clone(),
                });
            }
        }
        let cwd = entry.parent().map(Path::to_path_buf);
        Ok(Self::new(SidecarCommand {
            program: node,
            args: engine_args(&entry, &paths.data_dir),
            cwd,
        }))
    }

    /// A config with the default restart policy, limits and timeouts.
    #[must_use]
    pub fn new(command: SidecarCommand) -> Self {
        Self {
            command,
            backoff: Backoff::default(),
            shutdown_timeout: Duration::from_secs(5),
            limits: Limits::default(),
            pipe_failure_grace: Duration::from_millis(500),
            stderr_drain: Duration::from_secs(1),
        }
    }
}

/// The repository root, derived from this crate's location (`apps/desktop/src-tauri`).
#[cfg(debug_assertions)]
fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf)
}

/// Lifecycle state reported to the renderer on `engine://status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineState {
    Starting,
    Running,
    Crashed,
    Restarting,
    Failed,
    Stopped,
}

/// The `engine://status` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub state: EngineState,
    /// Sidecar instance number, starting at 1.
    pub instance: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_in_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// The redacted end of the sidecar's stderr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr_tail: Option<String>,
}

impl EngineStatus {
    fn new(state: EngineState, instance: u64) -> Self {
        Self {
            state,
            instance,
            pid: None,
            exit_code: None,
            retry_in_ms: None,
            message: None,
            stderr_tail: None,
        }
    }
}

/// Where the supervisor reports status changes and engine notifications.
pub trait SupervisorEvents: Send + Sync + 'static {
    fn status(&self, status: &EngineStatus);
    fn notification(&self, notification: &Notification);
}

/// Exit and pipe-failure bookkeeping shared by an instance's supervisor and I/O threads.
#[derive(Default)]
struct Lifecycle {
    state: Mutex<LifecycleState>,
    changed: Condvar,
}

#[derive(Default)]
struct LifecycleState {
    exited: bool,
    pipe_failure: Option<Disconnect>,
}

impl Lifecycle {
    fn lock(&self) -> MutexGuard<'_, LifecycleState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn mark_exited(&self) {
        self.lock().exited = true;
        self.changed.notify_all();
    }

    /// Waits up to `timeout` for the process to exit; returns whether it did.
    fn wait_exited(&self, timeout: Duration) -> bool {
        let state = self.lock();
        let (state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !state.exited)
            .unwrap_or_else(PoisonError::into_inner);
        state.exited
    }

    /// Records the first pipe failure; returns `false` if the process already exited.
    fn record_failure(&self, reason: Disconnect) -> bool {
        let mut state = self.lock();
        if state.exited {
            return false;
        }
        state.pipe_failure.get_or_insert(reason);
        true
    }

    fn pipe_failure(&self) -> Option<Disconnect> {
        self.lock().pipe_failure
    }
}

#[derive(Clone)]
struct Instance {
    client: Arc<RpcClient>,
    process: Arc<ContainedChild>,
    lifecycle: Arc<Lifecycle>,
}

impl Instance {
    /// Asks the engine to shut down: `engine.shutdown`, then end of stdin.
    fn request_shutdown(&self) {
        let _ = self
            .client
            .send_detached(SHUTDOWN_METHOD, Some(serde_json::json!({})));
        self.client.close_input();
    }

    /// A pipe failed (stdout closed or unreadable, or a write failed). If the process does not
    /// exit on its own within the grace period, its calls are rejected and its containment is
    /// killed; the supervisor then sees the exit and applies the restart policy.
    fn pipe_failed(&self, inner: &Inner, reason: Disconnect) {
        if self.lifecycle.wait_exited(inner.config.pipe_failure_grace) || inner.stopping() {
            // An exit (or a shutdown in progress) explains the closed pipe.
            return;
        }
        if !self.lifecycle.record_failure(reason) {
            return;
        }
        eprintln!("[verdict-shell] {reason}; stopping the engine");
        self.client.close(reason);
        if let Err(error) = self.process.kill_contained() {
            eprintln!("[verdict-shell] failed to stop the engine after a pipe failure: {error}");
        }
    }
}

struct Shared {
    current: Option<Instance>,
    stopping: bool,
    finished: bool,
    last_status: Option<EngineStatus>,
}

struct Inner {
    config: SupervisorConfig,
    events: Arc<dyn SupervisorEvents>,
    shared: Mutex<Shared>,
    changed: Condvar,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn emit(&self, status: EngineStatus) {
        self.lock().last_status = Some(status.clone());
        self.events.status(&status);
    }

    fn stopping(&self) -> bool {
        self.lock().stopping
    }

    /// Publishes a new instance. If shutdown already started, asks it to stop right away.
    fn install(&self, instance: &Instance) {
        let stopping = {
            let mut shared = self.lock();
            shared.current = Some(instance.clone());
            shared.stopping
        };
        if stopping {
            instance.request_shutdown();
        }
    }

    /// Sleeps for `delay` unless shutdown starts first. Returns `false` when stopping.
    fn sleep_unless_stopping(&self, delay: Duration) -> bool {
        let deadline = Instant::now() + delay;
        let mut shared = self.lock();
        while !shared.stopping {
            let now = Instant::now();
            if now >= deadline {
                return true;
            }
            shared = self
                .changed
                .wait_timeout(shared, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        false
    }
}

/// Owns the sidecar for the life of the app.
pub struct Supervisor {
    inner: Arc<Inner>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl Supervisor {
    /// Starts the supervisor thread, which starts the first sidecar instance.
    ///
    /// # Panics
    ///
    /// Panics if the OS cannot create the supervisor thread.
    #[must_use]
    pub fn start(config: SupervisorConfig, events: Arc<dyn SupervisorEvents>) -> Self {
        let inner = Arc::new(Inner {
            config,
            events,
            shared: Mutex::new(Shared {
                current: None,
                stopping: false,
                finished: false,
                last_status: None,
            }),
            changed: Condvar::new(),
        });
        let thread = thread::Builder::new()
            .name("verdict-sidecar-supervisor".into())
            .spawn({
                let inner = inner.clone();
                move || {
                    supervise(&inner);
                    inner.lock().finished = true;
                    inner.changed.notify_all();
                }
            })
            .expect("failed to start the sidecar supervisor thread");
        Self {
            inner,
            thread: Mutex::new(Some(thread)),
        }
    }

    /// The last reported status.
    #[must_use]
    pub fn status(&self) -> Option<EngineStatus> {
        self.inner.lock().last_status.clone()
    }

    /// Calls an engine method on the current instance.
    ///
    /// # Errors
    ///
    /// Returns the engine's error, or `engine_unavailable` when no instance is running.
    pub async fn call(&self, method: &str, params: Option<Value>) -> Result<Value, CallError> {
        let client = self
            .inner
            .lock()
            .current
            .as_ref()
            .map(|instance| instance.client.clone());
        match client {
            Some(client) => client.call(method, params).await,
            None => Err(CallError::Disconnected(Disconnect::Exited)),
        }
    }

    /// Sends `engine.shutdown`, waits up to the configured timeout for the sidecar to exit, then
    /// kills its containment. Blocks until the supervisor thread has finished.
    pub fn shutdown(&self) {
        let current = {
            let mut shared = self.inner.lock();
            shared.stopping = true;
            shared.current.clone()
        };
        self.inner.changed.notify_all();
        if let Some(instance) = &current {
            instance.request_shutdown();
        }

        let finished = self.wait_finished(self.inner.config.shutdown_timeout);
        if !finished {
            if let Some(instance) = self.inner.lock().current.clone()
                && let Err(error) = instance.process.kill_contained()
            {
                eprintln!("[verdict-shell] failed to kill the engine on shutdown: {error}");
            }
            self.wait_finished(Duration::from_secs(5));
        }
        let thread = self
            .thread
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(thread) = thread
            && thread.is_finished()
        {
            let _ = thread.join();
        }
    }

    fn wait_finished(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut shared = self.inner.lock();
        while !shared.finished {
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            shared = self
                .inner
                .changed
                .wait_timeout(shared, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        true
    }
}

impl Forwarder for Supervisor {
    async fn forward(&self, method: &str, params: Option<Value>) -> Result<Value, EngineCallError> {
        let running = self.inner.lock().current.is_some();
        if !running {
            return Err(EngineCallError::new(
                ErrorCode::EngineUnavailable,
                "the engine is not running",
            ));
        }
        self.call(method, params).await.map_err(Into::into)
    }
}

/// The supervisor loop.
fn supervise(inner: &Arc<Inner>) {
    let backoff = inner.config.backoff.clone();
    let mut crashes: VecDeque<Instant> = VecDeque::new();
    let mut number = 0u64;

    while !inner.stopping() {
        number += 1;
        inner.emit(EngineStatus::new(EngineState::Starting, number));
        let stderr = Arc::new(StderrSink::default());

        let (exit_code, message) = match start_instance(inner, &stderr) {
            Ok(instance) => run_instance(inner, &instance, number),
            Err(error) => {
                stderr.finish();
                (None, format!("the engine could not be started: {error}"))
            }
        };

        if inner.stopping() {
            break;
        }

        let now = Instant::now();
        crashes.push_back(now);
        while crashes
            .front()
            .is_some_and(|crash| now.duration_since(*crash) > backoff.window)
        {
            crashes.pop_front();
        }
        // Give the stderr reader a bounded chance to drain what the sidecar wrote before it
        // exited, so the published tail ends with its last words.
        if !stderr.wait_drained(inner.config.stderr_drain) {
            eprintln!("[verdict-shell] the engine's stderr did not close; publishing its tail");
        }
        let stderr_tail = stderr.tail();

        if crashes.len() >= backoff.max_crashes {
            inner.emit(EngineStatus {
                exit_code,
                message: Some(format!(
                    "{message}; it crashed {} times within {} s, so it is not restarted",
                    crashes.len(),
                    backoff.window.as_secs()
                )),
                stderr_tail,
                ..EngineStatus::new(EngineState::Failed, number)
            });
            return;
        }

        inner.emit(EngineStatus {
            exit_code,
            message: Some(message),
            stderr_tail,
            ..EngineStatus::new(EngineState::Crashed, number)
        });
        let exponent = u32::try_from(crashes.len() - 1).unwrap_or(u32::MAX).min(16);
        let delay = backoff
            .initial
            .saturating_mul(1 << exponent)
            .min(backoff.max);
        inner.emit(EngineStatus {
            retry_in_ms: Some(u64::try_from(delay.as_millis()).unwrap_or(u64::MAX)),
            ..EngineStatus::new(EngineState::Restarting, number)
        });
        if !inner.sleep_unless_stopping(delay) {
            break;
        }
    }
    inner.emit(EngineStatus::new(EngineState::Stopped, number));
}

/// Runs one started instance until it exits and tears it down. Returns the exit code and a
/// description of how it ended.
fn run_instance(inner: &Inner, instance: &Instance, number: u64) -> (Option<i32>, String) {
    inner.install(instance);
    inner.emit(EngineStatus {
        pid: Some(instance.process.pid()),
        ..EngineStatus::new(EngineState::Running, number)
    });
    let exit = instance.process.wait_exit();
    instance.lifecycle.mark_exited();
    inner.lock().current = None;
    instance.client.close(Disconnect::Exited);
    // Tear down whatever the instance started before anything else runs.
    let cleanup = instance
        .process
        .kill_contained()
        .and_then(|()| instance.process.reap());
    if let Err(error) = &cleanup {
        eprintln!("[verdict-shell] failed to clean up the engine's containment: {error}");
    }

    let mut message = match &exit {
        Ok(code) => format!("the engine exited ({})", describe(*code)),
        Err(error) => format!("waiting for the engine failed: {error}"),
    };
    if let Some(failure) = instance.lifecycle.pipe_failure() {
        message = format!("{failure}, so the shell stopped it; {message}");
    }
    if let Err(error) = cleanup {
        message.push_str(&format!("; its processes could not be cleaned up: {error}"));
    }
    (exit.ok().flatten(), message)
}

fn describe(code: Option<i32>) -> String {
    code.map_or_else(
        || "killed by a signal".into(),
        |code| format!("exit code {code}"),
    )
}

/// Spawns one contained instance and its I/O threads.
fn start_instance(inner: &Arc<Inner>, stderr_sink: &Arc<StderrSink>) -> std::io::Result<Instance> {
    let process = Arc::new(spawn_contained(&inner.config.command)?);
    let missing = || std::io::Error::other("the sidecar's stdio is missing");
    let stdin = process.take_stdin().ok_or_else(missing)?;
    let stdout = process.take_stdout().ok_or_else(missing)?;
    let stderr = process.take_stderr().ok_or_else(missing)?;

    let (sender, lines) = outbox();
    let instance = Instance {
        client: Arc::new(RpcClient::with_limits(sender, inner.config.limits)),
        process,
        lifecycle: Arc::new(Lifecycle::default()),
    };
    spawn_io("verdict-sidecar-stderr", {
        let sink = stderr_sink.clone();
        move || collect_stderr(stderr, &sink)
    })?;
    spawn_io("verdict-sidecar-stdin", {
        let (inner, instance) = (inner.clone(), instance.clone());
        move || {
            if let Err(error) = write_lines(stdin, lines) {
                instance.pipe_failed(&inner, Disconnect::WriteFailed(error.kind()));
            }
        }
    })?;
    spawn_io("verdict-sidecar-stdout", {
        let (inner, instance) = (inner.clone(), instance.clone());
        move || {
            read_frames(stdout, &instance.client, inner.events.as_ref());
            instance.pipe_failed(&inner, Disconnect::OutputClosed);
        }
    })?;
    Ok(instance)
}

fn spawn_io(name: &str, work: impl FnOnce() + Send + 'static) -> std::io::Result<()> {
    thread::Builder::new()
        .name(name.into())
        .spawn(work)
        .map(drop)
}

/// Writes queued request lines until the queue closes (`Ok`) or a write fails (`Err`).
/// Returning drops the queue's receiver and the sidecar's stdin.
fn write_lines(mut stdin: File, lines: OutboxReceiver) -> std::io::Result<()> {
    for line in lines {
        stdin.write_all(&line)?;
        stdin.flush()?;
    }
    Ok(())
}

/// Reads frames until stdout ends or fails.
fn read_frames(stdout: File, client: &RpcClient, events: &dyn SupervisorEvents) {
    let mut reader = BoundedLineReader::new(stdout);
    while let Ok(Some(frame)) = reader.next_frame() {
        if frame == Frame::Oversized {
            eprintln!("[verdict-shell] discarded a line from the engine over the size cap");
        }
        if let Some(notification) = client.handle_frame(frame) {
            events.notification(&notification);
        }
    }
}

fn collect_stderr(mut stderr: File, sink: &StderrSink) {
    let mut buffer = [0u8; 4096];
    let mut cap = LineCap::default();
    loop {
        match stderr.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let _ = cap.forward(&buffer[..n], &mut std::io::stderr().lock());
                sink.push(&buffer[..n]);
            }
        }
    }
    sink.finish();
}

/// Forwards a byte stream line by line, cutting every line after [`FORWARDED_LINE_BYTES`].
#[derive(Default)]
struct LineCap {
    /// Bytes of the current line seen so far (forwarded or not).
    column: usize,
    /// The current line was already cut and its marker written.
    truncated: bool,
}

impl LineCap {
    /// Writes the next chunk of the stream to `out`.
    fn forward(&mut self, bytes: &[u8], out: &mut impl Write) -> std::io::Result<()> {
        for segment in bytes.split_inclusive(|&byte| byte == b'\n') {
            let (content, newline) = match segment.split_last() {
                Some((b'\n', content)) => (content, true),
                _ => (segment, false),
            };
            if !self.truncated {
                let room = FORWARDED_LINE_BYTES.saturating_sub(self.column);
                if content.len() <= room {
                    out.write_all(content)?;
                } else {
                    out.write_all(&content[..utf8_floor(content, room)])?;
                    out.write_all(TRUNCATION_MARKER)?;
                    self.truncated = true;
                }
            }
            self.column = self.column.saturating_add(content.len());
            if newline {
                out.write_all(b"\n")?;
                self.column = 0;
                self.truncated = false;
            }
        }
        Ok(())
    }
}

/// The largest index `<= at` that does not split a UTF-8 sequence of `bytes`.
fn utf8_floor(bytes: &[u8], at: usize) -> usize {
    let mut index = at.min(bytes.len());
    while index > 0 && index < bytes.len() && bytes[index] & 0xC0 == 0x80 {
        index -= 1;
    }
    index
}

/// The last few KiB of one instance's stderr, plus whether the reader reached its end.
#[derive(Default)]
struct StderrSink {
    state: Mutex<(StderrTail, bool)>,
    drained: Condvar,
}

impl StderrSink {
    fn lock(&self) -> MutexGuard<'_, (StderrTail, bool)> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn push(&self, bytes: &[u8]) {
        self.lock().0.push(bytes);
    }

    fn finish(&self) {
        self.lock().1 = true;
        self.drained.notify_all();
    }

    /// Waits up to `timeout` for the reader to reach the end of stderr.
    fn wait_drained(&self, timeout: Duration) -> bool {
        let state = self.lock();
        let (state, _) = self
            .drained
            .wait_timeout_while(state, timeout, |state| !state.1)
            .unwrap_or_else(PoisonError::into_inner);
        state.1
    }

    /// The redacted tail, or `None` if the sidecar wrote nothing.
    fn tail(&self) -> Option<String> {
        let text = self.lock().0.text();
        (!text.is_empty()).then(|| redact(&text))
    }
}

/// The last few KiB of the sidecar's stderr.
#[derive(Default)]
struct StderrTail(VecDeque<u8>);

impl StderrTail {
    fn push(&mut self, bytes: &[u8]) {
        self.0.extend(bytes);
        let excess = self.0.len().saturating_sub(STDERR_TAIL_BYTES);
        self.0.drain(..excess);
    }

    fn text(&self) -> String {
        let bytes: Vec<u8> = self.0.iter().copied().collect();
        String::from_utf8_lossy(&bytes).trim().to_owned()
    }
}

#[cfg(test)]
mod tests;
