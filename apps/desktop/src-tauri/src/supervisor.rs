//! Sidecar supervision: start, restart with back-off, shutdown.
//!
//! One supervisor thread owns the sidecar for the life of the app. It spawns each instance (on
//! Linux the death signal is tied to this thread), waits for it to exit, tears down its
//! containment, and restarts it with back-off. After too many crashes in a short window it stops
//! and reports the error with the tail of the sidecar's stderr.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::engine_call::{EngineCallError, ErrorCode, Forwarder};
use crate::ndjson::{BoundedLineReader, Frame};
use crate::process::{ContainedChild, SidecarCommand, find_on_path, spawn_contained};
use crate::rpc::{CallError, Disconnect, Notification, RpcClient};

/// The engine method sent on app close. It is `internal`, so the renderer can never send it.
pub const SHUTDOWN_METHOD: &str = "engine.shutdown";

/// How much of the sidecar's stderr is kept for error reports.
const STDERR_TAIL_BYTES: usize = 8 * 1024;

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
}

impl SupervisorConfig {
    /// Development: the host `node` runs the workspace build of the CLI
    /// (`packages/cli/dist/main.js engine --stdio`), resolved relative to the workspace root.
    #[must_use]
    pub fn development() -> Self {
        let workspace = workspace_root();
        let node = find_on_path("node").unwrap_or_else(|| PathBuf::from("node"));
        Self::new(SidecarCommand {
            program: node,
            args: vec![
                workspace
                    .join("packages")
                    .join("cli")
                    .join("dist")
                    .join("main.js")
                    .into_os_string(),
                "engine".into(),
                "--stdio".into(),
            ],
            cwd: Some(workspace),
        })
    }

    /// A config with the default restart policy and a 5 s shutdown wait.
    #[must_use]
    pub fn new(command: SidecarCommand) -> Self {
        Self {
            command,
            backoff: Backoff::default(),
            shutdown_timeout: Duration::from_secs(5),
        }
    }
}

/// The repository root, derived from this crate's location (`apps/desktop/src-tauri`).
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

#[derive(Clone)]
struct Instance {
    client: Arc<RpcClient>,
    process: Arc<ContainedChild>,
}

impl Instance {
    /// Asks the engine to shut down: `engine.shutdown`, then end of stdin.
    fn request_shutdown(&self) {
        let _ = self
            .client
            .send_detached(SHUTDOWN_METHOD, Some(serde_json::json!({})));
        self.client.close_input();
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
            if let Some(instance) = self.inner.lock().current.clone() {
                let _ = instance.process.kill_contained();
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
        let tail = Arc::new(Mutex::new(StderrTail::default()));

        let (exit_code, message) = match start_instance(inner, &tail) {
            Ok(instance) => {
                inner.install(&instance);
                inner.emit(EngineStatus {
                    pid: Some(instance.process.pid()),
                    ..EngineStatus::new(EngineState::Running, number)
                });
                let exit = instance.process.wait_exit();
                inner.lock().current = None;
                instance.client.close(&Disconnect::Exited);
                // Tear down whatever the instance started before anything else runs.
                if let Err(error) = instance.process.kill_contained() {
                    eprintln!("[verdict-shell] failed to kill the sidecar's containment: {error}");
                }
                let _ = instance.process.reap();
                match exit {
                    Ok(code) => (code, format!("the engine exited ({})", describe(code))),
                    Err(error) => (None, format!("waiting for the engine failed: {error}")),
                }
            }
            Err(error) => (None, format!("the engine could not be started: {error}")),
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
        let stderr_tail = tail.lock().unwrap_or_else(PoisonError::into_inner).text();
        let stderr_tail = (!stderr_tail.is_empty()).then_some(stderr_tail);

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

fn describe(code: Option<i32>) -> String {
    code.map_or_else(
        || "killed by a signal".into(),
        |code| format!("exit code {code}"),
    )
}

/// Spawns one contained instance and its I/O threads.
fn start_instance(inner: &Arc<Inner>, tail: &Arc<Mutex<StderrTail>>) -> std::io::Result<Instance> {
    let process = Arc::new(spawn_contained(&inner.config.command)?);
    let missing = || std::io::Error::other("the sidecar's stdio is missing");
    let stdin = process.take_stdin().ok_or_else(missing)?;
    let stdout = process.take_stdout().ok_or_else(missing)?;
    let stderr = process.take_stderr().ok_or_else(missing)?;

    let (outbox, lines) = mpsc::channel::<Vec<u8>>();
    let client = Arc::new(RpcClient::new(outbox));
    spawn_io("verdict-sidecar-stdin", move || write_lines(stdin, &lines))?;
    spawn_io("verdict-sidecar-stdout", {
        let client = client.clone();
        let events = inner.events.clone();
        move || read_frames(stdout, &client, events.as_ref())
    })?;
    spawn_io("verdict-sidecar-stderr", {
        let tail = tail.clone();
        move || collect_stderr(stderr, &tail)
    })?;
    Ok(Instance { client, process })
}

fn spawn_io(name: &str, work: impl FnOnce() + Send + 'static) -> std::io::Result<()> {
    thread::Builder::new()
        .name(name.into())
        .spawn(work)
        .map(drop)
}

/// Writes queued request lines; dropping the queue's sender ends the sidecar's stdin.
fn write_lines(mut stdin: File, lines: &mpsc::Receiver<Vec<u8>>) {
    for line in lines {
        if stdin.write_all(&line).and_then(|()| stdin.flush()).is_err() {
            break;
        }
    }
}

fn read_frames(stdout: File, client: &RpcClient, events: &dyn SupervisorEvents) {
    let mut reader = BoundedLineReader::new(stdout);
    while let Ok(Some(frame)) = reader.next_frame() {
        if let Frame::Oversized { len } = frame {
            eprintln!("[verdict-shell] discarded a {len}-byte line from the engine");
        }
        if let Some(notification) = client.handle_frame(frame) {
            events.notification(&notification);
        }
    }
    client.close(&Disconnect::Exited);
}

fn collect_stderr(mut stderr: File, tail: &Mutex<StderrTail>) {
    let mut buffer = [0u8; 4096];
    loop {
        match stderr.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let _ = std::io::stderr().write_all(&buffer[..n]);
                tail.lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(&buffer[..n]);
            }
        }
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
