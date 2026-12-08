//! Supervisor tests against the fixture sidecar (`tests/fixtures/sidecar.mjs`, run on the host
//! `node`).

use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::*;
use crate::test_support::{KillOnDrop, ProcessWatch, fixture, node, parent_process, park_helper};

const TIMEOUT: Duration = Duration::from_secs(20);

#[test]
fn node_inspector_overrides_are_filtered_without_matching_other_node_settings() {
    for name in [
        "NODE_OPTIONS",
        "node_OPTIONS",
        "NODE_INSPECT",
        "NODE_INSPECTOR_PORT",
    ] {
        assert!(is_node_inspector_variable(OsStr::new(name)), "{name}");
    }
    for name in [
        "PATH",
        "NODE_ENV",
        "NODE_EXTRA_CA_CERTS",
        "NODE_OPTIONS_BACKUP",
    ] {
        assert!(!is_node_inspector_variable(OsStr::new(name)), "{name}");
    }
}

#[derive(Default)]
struct Recorder {
    log: Mutex<(Vec<EngineStatus>, Vec<Notification>)>,
    changed: Condvar,
}

impl SupervisorEvents for Recorder {
    fn status(&self, status: &EngineStatus) {
        self.log.lock().unwrap().0.push(status.clone());
        self.changed.notify_all();
    }

    fn notification(&self, notification: &Notification) {
        self.log.lock().unwrap().1.push(notification.clone());
        self.changed.notify_all();
    }
}

impl Recorder {
    /// Waits until a status matching `predicate` was reported, and returns it.
    fn wait_status(&self, predicate: impl Fn(&EngineStatus) -> bool) -> EngineStatus {
        let deadline = Instant::now() + TIMEOUT;
        let mut log = self.log.lock().unwrap();
        loop {
            if let Some(status) = log.0.iter().find(|status| predicate(status)) {
                return status.clone();
            }
            let now = Instant::now();
            assert!(now < deadline, "status not reported; got {:?}", log.0);
            log = self.changed.wait_timeout(log, deadline - now).unwrap().0;
        }
    }

    fn running(&self, instance: u64) -> EngineStatus {
        self.wait_status(|status| {
            status.state == EngineState::Running && status.instance == instance
        })
    }

    fn states(&self) -> Vec<(EngineState, u64)> {
        self.log
            .lock()
            .unwrap()
            .0
            .iter()
            .map(|status| (status.state, status.instance))
            .collect()
    }

    fn notifications(&self) -> Vec<Notification> {
        self.log.lock().unwrap().1.clone()
    }
}

fn config(extra_args: &[&str]) -> SupervisorConfig {
    let mut args = vec![fixture("sidecar.mjs").into_os_string()];
    args.extend(extra_args.iter().map(Into::into));
    SupervisorConfig {
        backoff: Backoff {
            initial: Duration::from_millis(50),
            max: Duration::from_millis(200),
            max_crashes: 3,
            window: Duration::from_secs(60),
        },
        ..SupervisorConfig::new(SidecarCommand {
            program: node(),
            args,
            cwd: None,
        })
    }
}

fn start(extra_args: &[&str]) -> (Supervisor, Arc<Recorder>) {
    let recorder = Arc::new(Recorder::default());
    let supervisor = Supervisor::start(config(extra_args), recorder.clone());
    recorder.running(1);
    (supervisor, recorder)
}

fn disconnected(reason: Disconnect) -> Result<Value, CallError> {
    Err(CallError::Disconnected(reason))
}

#[tokio::test]
async fn ping_round_trip_and_event_forwarding() {
    let (supervisor, recorder) = start(&[]);
    let pong = supervisor.call("engine.ping", None).await.unwrap();
    assert_eq!(pong["pong"], true);

    assert_eq!(
        supervisor
            .call("fixture.notify", Some(json!({ "count": 3 })))
            .await,
        Ok(json!({ "sent": 3 }))
    );
    let seqs: Vec<Value> = recorder
        .notifications()
        .iter()
        .map(|notification| {
            assert_eq!(notification.method, "run.event");
            notification.params.as_ref().unwrap()["seq"].clone()
        })
        .collect();
    assert_eq!(seqs, vec![json!(1), json!(2), json!(3)]);

    let error = supervisor.call("engine.nope", None).await.unwrap_err();
    assert!(matches!(error, CallError::Engine(ref engine) if engine.code == -32601));
    supervisor.shutdown();
}

#[tokio::test]
async fn concurrent_replies_are_matched_by_id() {
    let (supervisor, _recorder) = start(&[]);
    let slow = supervisor.call(
        "fixture.delayed",
        Some(json!({ "ms": 300, "value": "slow" })),
    );
    let medium = supervisor.call(
        "fixture.delayed",
        Some(json!({ "ms": 150, "value": "medium" })),
    );
    let fast = supervisor.call("fixture.delayed", Some(json!({ "ms": 0, "value": "fast" })));
    let (slow, medium, fast) = tokio::join!(slow, medium, fast);
    assert_eq!(
        (slow, medium, fast),
        (Ok(json!("slow")), Ok(json!("medium")), Ok(json!("fast")))
    );
    supervisor.shutdown();
}

/// Sends `trigger` while two slow calls are outstanding; both must be rejected with `reason`.
async fn outstanding_calls_fail_on(trigger: &str, params: Value, reason: Disconnect) {
    let (supervisor, _recorder) = start(&[]);
    let first = supervisor.call("fixture.delayed", Some(json!({ "ms": 5_000, "value": 1 })));
    let second = supervisor.call("fixture.delayed", Some(json!({ "ms": 5_000, "value": 2 })));
    let trigger = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        supervisor.call(trigger, Some(params)).await
    };
    let (first, second, trigger) = tokio::join!(first, second, trigger);
    assert_eq!(first, disconnected(reason));
    assert_eq!(second, disconnected(reason));
    assert_eq!(trigger, disconnected(reason));

    // The instance itself keeps working.
    assert_eq!(
        supervisor.call("engine.ping", None).await.unwrap()["pong"],
        true
    );
    supervisor.shutdown();
}

#[tokio::test]
async fn an_unparseable_frame_from_the_sidecar_rejects_every_outstanding_call() {
    outstanding_calls_fail_on(
        "fixture.garbage",
        json!({}),
        Disconnect::Uncorrelatable("unparseable frame"),
    )
    .await;
}

#[tokio::test]
async fn an_unknown_id_from_the_sidecar_rejects_every_outstanding_call() {
    outstanding_calls_fail_on(
        "fixture.unknownId",
        json!({}),
        Disconnect::UnknownId(987654),
    )
    .await;
}

#[tokio::test]
async fn a_sidecar_line_over_8_mib_is_discarded_and_rejects_every_outstanding_call() {
    let bytes = crate::ndjson::MAX_LINE_BYTES + 1024 * 1024;
    outstanding_calls_fail_on(
        "fixture.oversize",
        json!({ "bytes": bytes }),
        Disconnect::OversizedLine,
    )
    .await;
}

#[tokio::test]
async fn an_oversized_line_that_never_ends_rejects_every_outstanding_call_at_once() {
    let (supervisor, _recorder) = start(&[]);
    let first = supervisor.call("fixture.delayed", Some(json!({ "ms": 10_000, "value": 1 })));
    let trigger = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let bytes = crate::ndjson::MAX_LINE_BYTES + 1024 * 1024;
        supervisor
            .call(
                "fixture.oversize",
                Some(json!({ "bytes": bytes, "terminate": false })),
            )
            .await
    };
    let started = Instant::now();
    let (first, trigger) = tokio::join!(first, trigger);
    assert_eq!(first, disconnected(Disconnect::OversizedLine));
    assert_eq!(trigger, disconnected(Disconnect::OversizedLine));
    assert!(
        started.elapsed() < Duration::from_secs(8),
        "the calls waited for the line to end"
    );
    supervisor.shutdown();
}

/// Marks a run of this test binary as a pipe-closing sidecar (an extra test-name filter that
/// matches nothing), so `cargo test -- --ignored` alone never starts the endless helpers.
const PIPE_HELPER_ARG: &str = "verdict-pipe-closing-sidecar";

/// A sidecar that is this test binary running `helper`: a native process that can really close
/// its stdin or stdout handle (Node cannot: libuv never closes descriptors 0-2 on Windows).
fn pipe_closing_sidecar(helper: &str) -> SupervisorConfig {
    SupervisorConfig {
        backoff: Backoff {
            initial: Duration::from_millis(50),
            max: Duration::from_millis(200),
            max_crashes: 3,
            window: Duration::from_secs(60),
        },
        ..SupervisorConfig::new(SidecarCommand {
            program: std::env::current_exe().unwrap(),
            args: vec![
                format!("supervisor::tests::{helper}").into(),
                PIPE_HELPER_ARG.into(),
                "--exact".into(),
                "--ignored".into(),
                "--test-threads=1".into(),
                // Terse output: only a banner line at start, nothing while the helper runs.
                "--quiet".into(),
            ],
            cwd: None,
        })
    }
}

/// Closes this process's standard input (0) or output (1) handle.
fn close_standard_handle(which: u8) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Console::{
            GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
        };
        let id = if which == 0 {
            STD_INPUT_HANDLE
        } else {
            STD_OUTPUT_HANDLE
        };
        // SAFETY: plain calls on this process's own standard handle.
        unsafe { CloseHandle(GetStdHandle(id)) };
    }
    #[cfg(unix)]
    // SAFETY: plain syscall on this process's own descriptor.
    unsafe {
        libc::close(i32::from(which));
    }
}

fn run_pipe_helper(which: u8, after: Duration) {
    if !std::env::args().any(|arg| arg == PIPE_HELPER_ARG) {
        return;
    }
    std::thread::sleep(after);
    close_standard_handle(which);
    park_helper();
}

#[test]
#[ignore = "sidecar process for a_failed_write_rejects_calls_and_restarts_the_engine"]
fn stdin_closing_sidecar() {
    run_pipe_helper(0, Duration::from_millis(300));
}

#[test]
#[ignore = "sidecar process for a_closed_stdout_rejects_calls_and_restarts_the_engine"]
fn stdout_closing_sidecar() {
    run_pipe_helper(1, Duration::from_millis(2000));
}

/// Waits for the first crash and checks that the restart policy took over.
fn crashed_then_restarting(recorder: &Recorder, expected: &str) {
    let crashed = recorder.wait_status(|status| status.state == EngineState::Crashed);
    assert_eq!(crashed.instance, 1);
    assert!(
        crashed
            .message
            .as_deref()
            .is_some_and(|message| message.contains(expected)),
        "{crashed:?}"
    );
    recorder.wait_status(|status| status.state == EngineState::Restarting);
    recorder.running(2);
}

#[tokio::test]
async fn a_closed_stdout_rejects_calls_and_restarts_the_engine() {
    let recorder = Arc::new(Recorder::default());
    let supervisor = Supervisor::start(
        pipe_closing_sidecar("stdout_closing_sidecar"),
        recorder.clone(),
    );
    recorder.running(1);
    // After the test harness banner, before the sidecar closes its stdout (and keeps running).
    tokio::time::sleep(Duration::from_millis(800)).await;
    let started = Instant::now();
    let outstanding = supervisor.call("fixture.never", None).await;
    assert_eq!(outstanding, disconnected(Disconnect::OutputClosed));
    assert!(started.elapsed() < Duration::from_secs(10));
    crashed_then_restarting(&recorder, "closed its output");
    supervisor.shutdown();
}

#[tokio::test]
async fn a_failed_write_rejects_calls_and_restarts_the_engine() {
    let recorder = Arc::new(Recorder::default());
    let supervisor = Supervisor::start(
        pipe_closing_sidecar("stdin_closing_sidecar"),
        recorder.clone(),
    );
    recorder.running(1);
    // The sidecar closes its stdin and keeps running: the next request cannot be written.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let error = supervisor.call("engine.ping", None).await.unwrap_err();
    assert!(
        matches!(error, CallError::Disconnected(Disconnect::WriteFailed(_))),
        "{error:?}"
    );
    crashed_then_restarting(&recorder, "could not be sent");
    supervisor.shutdown();
}

#[tokio::test]
async fn the_published_stderr_tail_is_drained_and_redacted() {
    let (supervisor, recorder) = start(&[]);
    // Megabytes of stderr right before the exit: the tail must still end with the last line.
    let _ = supervisor
        .call(
            "fixture.crash",
            Some(json!({ "code": 5, "stderrFill": 4 * 1024 * 1024, "secret": "OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234" })),
        )
        .await;
    let crashed = recorder.wait_status(|status| status.state == EngineState::Crashed);
    let tail = crashed.stderr_tail.unwrap();
    assert!(
        tail.ends_with("fixture crashing with code 5"),
        "the tail misses the last line: {:?}",
        &tail[tail.len().saturating_sub(200)..]
    );
    assert!(tail.len() <= STDERR_TAIL_BYTES);
    assert!(!tail.contains("sk-proj-"), "the secret reached the status");
    assert!(tail.contains("OPENAI_API_KEY=[redacted]"));
    supervisor.shutdown();
}

#[tokio::test]
async fn a_crash_is_reported_and_followed_by_a_restart_after_which_ping_succeeds() {
    let (supervisor, recorder) = start(&[]);
    let first_pid = recorder.running(1).pid.unwrap();
    let tree = supervisor.call("fixture.spawnTree", None).await.unwrap();
    let watches: Vec<ProcessWatch> = ["child", "grandchild"]
        .iter()
        .map(|role| ProcessWatch::new(u32::try_from(tree[role].as_u64().unwrap()).unwrap()))
        .collect();

    let outstanding = supervisor.call("fixture.delayed", Some(json!({ "ms": 5_000, "value": 0 })));
    let crash = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        supervisor
            .call("fixture.crash", Some(json!({ "code": 7 })))
            .await
    };
    let (outstanding, crash) = tokio::join!(outstanding, crash);
    assert_eq!(outstanding, disconnected(Disconnect::Exited));
    assert_eq!(crash, disconnected(Disconnect::Exited));

    let crashed = recorder.wait_status(|status| status.state == EngineState::Crashed);
    assert_eq!(crashed.instance, 1);
    assert_eq!(crashed.exit_code, Some(7));
    assert!(
        crashed
            .stderr_tail
            .as_deref()
            .is_some_and(|tail| tail.contains("fixture crashing with code 7"))
    );
    recorder.wait_status(|status| status.state == EngineState::Restarting);
    let second = recorder.running(2);
    assert_ne!(second.pid, Some(first_pid));

    // The crashed instance's descendants were torn down with its containment.
    for watch in &watches {
        assert!(
            watch.wait_gone(TIMEOUT),
            "{} survived the crash",
            watch.pid()
        );
    }

    assert_eq!(
        supervisor.call("engine.ping", None).await.unwrap()["pong"],
        true
    );
    supervisor.shutdown();
}

#[tokio::test]
async fn three_crashes_within_the_window_stop_the_supervisor_with_the_stderr_tail() {
    let (supervisor, recorder) = start(&[]);
    for instance in 1..=3 {
        recorder.running(instance);
        let _ = supervisor
            .call("fixture.crash", Some(json!({ "code": 3 })))
            .await;
    }
    let failed = recorder.wait_status(|status| status.state == EngineState::Failed);
    assert_eq!(failed.instance, 3);
    assert!(
        failed
            .stderr_tail
            .as_deref()
            .is_some_and(|tail| tail.contains("fixture crashing with code 3"))
    );
    let error = supervisor.forward("engine.ping", None).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::EngineUnavailable);
    supervisor.shutdown();
    assert!(!recorder.states().contains(&(EngineState::Running, 4)));
}

#[tokio::test]
async fn shutdown_sends_engine_shutdown_and_stops_the_sidecar() {
    let marker = std::env::temp_dir().join(format!(
        "verdict-shutdown-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    let _ = std::fs::remove_file(&marker);
    let (supervisor, recorder) = start(&["--shutdown-marker", marker.to_str().unwrap()]);
    let pid = recorder.running(1).pid.unwrap();
    let watch = ProcessWatch::new(pid);

    let started = Instant::now();
    supervisor.shutdown();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "shutdown waited for the timeout"
    );
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "shutdown");
    let _ = std::fs::remove_file(&marker);
    assert!(watch.wait_gone(TIMEOUT));
    let states = recorder.states();
    assert_eq!(states.last(), Some(&(EngineState::Stopped, 1)));
    assert!(!states.contains(&(EngineState::Crashed, 1)));
}

/// Guards against a containment kill hitting the wrong target: the shell, its parent (`cargo`
/// here, the user's session or a CI runner in real use) and an unrelated child of the shell
/// survive an engine crash, the kill of its containment, the restart and the shutdown. On Linux
/// the unrelated child shares the shell's process group, so this also proves that only the
/// sidecar's own group is signalled.
#[tokio::test]
async fn the_shell_its_parent_and_an_unrelated_child_survive_engine_restarts() {
    let parent = parent_process();
    assert!(!parent.is_gone(), "the parent of the test is running");
    let mut unrelated = KillOnDrop::spawn(
        std::process::Command::new(node())
            .args([fixture("sidecar.mjs").into_os_string(), "grandchild".into()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null()),
    );
    #[cfg(unix)]
    {
        let pgid = |pid: u32| {
            // SAFETY: plain syscall.
            unsafe { libc::getpgid(libc::pid_t::try_from(pid).unwrap()) }
        };
        assert_eq!(
            pgid(unrelated.0.id()),
            pgid(std::process::id()),
            "the unrelated child shares the shell's group"
        );
    }
    let (supervisor, recorder) = start(&[]);
    let tree = supervisor.call("fixture.spawnTree", None).await.unwrap();
    let group_member =
        ProcessWatch::new(u32::try_from(tree["grandchild"].as_u64().unwrap()).unwrap());

    let _ = supervisor
        .call("fixture.crash", Some(json!({ "code": 1 })))
        .await;
    recorder.running(2);
    assert!(
        group_member.wait_gone(TIMEOUT),
        "the sidecar's containment survived"
    );
    assert!(
        unrelated.is_running(),
        "an unrelated child of the shell was killed"
    );

    supervisor.shutdown();
    assert!(unrelated.is_running());
    assert!(!parent.is_gone(), "the parent of the test was killed");
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "verdict-{name}-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn the_bundled_sidecar_is_resolved_from_the_install_and_never_falls_back() {
    let root = temp_dir("bundled");
    let paths = SidecarPaths {
        exe_dir: root.join("bin"),
        resource_dir: root.join("resources"),
        data_dir: root.join("data"),
    };
    let missing = SupervisorConfig::bundled(&paths).unwrap_err();
    assert_eq!(missing.what, "Node runtime");
    assert_eq!(missing.path, paths.exe_dir.join(BUNDLED_NODE));

    std::fs::create_dir_all(&paths.exe_dir).unwrap();
    std::fs::write(paths.exe_dir.join(BUNDLED_NODE), b"").unwrap();
    let missing = SupervisorConfig::bundled(&paths).unwrap_err();
    assert_eq!(missing.what, "engine entry point");

    let entry = paths
        .resource_dir
        .join("engine")
        .join("dist")
        .join("main.js");
    std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
    std::fs::write(&entry, b"").unwrap();
    let config = SupervisorConfig::bundled(&paths).unwrap();
    assert_eq!(config.command.program, paths.exe_dir.join(BUNDLED_NODE));
    let args: Vec<_> = config
        .command
        .args
        .iter()
        .map(|arg| arg.to_str().unwrap())
        .collect();
    assert_eq!(
        args,
        [
            entry.to_str().unwrap(),
            "engine",
            "--stdio",
            "--data-dir",
            paths.data_dir.to_str().unwrap()
        ]
    );
    assert!(
        !config
            .command
            .args
            .iter()
            .any(|arg| { arg.to_string_lossy().contains(env!("CARGO_MANIFEST_DIR")) }),
        "no workspace path"
    );

    // A relative install location is never trusted (it would resolve against the cwd).
    let relative = SidecarPaths {
        exe_dir: "bin".into(),
        ..paths
    };
    assert!(SupervisorConfig::bundled(&relative).is_err());
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(debug_assertions)]
#[test]
fn the_development_sidecar_receives_the_data_dir() {
    let data_dir = std::path::Path::new("/data/verdict");
    let config = SupervisorConfig::development(data_dir);
    let args: Vec<_> = config
        .command
        .args
        .iter()
        .map(|arg| arg.to_string_lossy())
        .collect();
    assert_eq!(&args[1..4], ["engine", "--stdio", "--data-dir"]);
    assert_eq!(args[4], data_dir.to_string_lossy());
}

/// The real round trip: the development sidecar (host `node` + `packages/cli/dist/main.js
/// engine --stdio --data-dir <dir>`) answers `engine.ping` through the shell's supervisor and
/// envelope, and shuts down cleanly on `engine.shutdown`. Needs the workspace build
/// (`pnpm typecheck`).
#[cfg(debug_assertions)]
#[tokio::test]
async fn the_development_sidecar_answers_ping_and_shuts_down() {
    let data_dir = temp_dir("dev-sidecar");
    let config = SupervisorConfig::development(&data_dir);
    let entry = std::path::PathBuf::from(&config.command.args[0]);
    assert!(
        entry.is_file(),
        "{} is missing: run `pnpm typecheck` (or `pnpm build`) first",
        entry.display()
    );
    let recorder = Arc::new(Recorder::default());
    let supervisor = Supervisor::start(config, recorder.clone());
    recorder.running(1);

    let reply = supervisor
        .call("engine.ping", Some(json!({ "message": "hello" })))
        .await
        .unwrap();
    assert_eq!(reply["message"], "hello");
    assert!(reply["engineVersion"].is_string());
    assert!(reply["receivedAt"].is_u64());
    assert!(
        data_dir.join("verdict.db").is_file(),
        "the engine opened its database in the data directory it was given"
    );

    // The engine validates params with the shared contract.
    let error = supervisor
        .call("engine.ping", Some(json!({ "message": 1 })))
        .await
        .unwrap_err();
    assert!(matches!(error, CallError::Engine(_)), "{error:?}");

    let started = Instant::now();
    supervisor.shutdown();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "shutdown hit the timeout"
    );
    let states = recorder.states();
    assert_eq!(states.last(), Some(&(EngineState::Stopped, 1)));
    assert!(!states.contains(&(EngineState::Crashed, 1)));
    let _ = std::fs::remove_dir_all(&data_dir);
}

/// Forwards `chunks` through a fresh [`LineCap`] and returns what came out.
fn capped(chunks: &[&[u8]]) -> Vec<u8> {
    let mut cap = LineCap::default();
    let mut out = Vec::new();
    for chunk in chunks {
        cap.forward(chunk, &mut out).unwrap();
    }
    out
}

#[test]
fn forwarded_stderr_lines_up_to_the_cap_are_unchanged_across_chunks() {
    let mut input = vec![b'a'; FORWARDED_LINE_BYTES];
    input.extend_from_slice(b"\nshort\n\nlast without newline");
    let (first, rest) = input.split_at(1000);
    let (second, third) = rest.split_at(FORWARDED_LINE_BYTES - first.len());
    assert_eq!(capped(&[first, second, third]), input);
}

#[test]
fn a_forwarded_stderr_line_over_the_cap_is_cut_once_with_a_marker() {
    let mut input = vec![b'e'; 4 * 1024 * 1024];
    input.extend_from_slice(b"\nfixture crashing\n");
    let chunks: Vec<&[u8]> = input.chunks(4096).collect();
    let mut expected = vec![b'e'; FORWARDED_LINE_BYTES];
    expected.extend_from_slice(TRUNCATION_MARKER);
    expected.extend_from_slice(b"\nfixture crashing\n");
    assert_eq!(capped(&chunks), expected);

    // A line that fills the cap exactly in one chunk is cut when the next chunk continues it.
    let exact = vec![b'x'; FORWARDED_LINE_BYTES];
    let mut cut = exact.clone();
    cut.extend_from_slice(TRUNCATION_MARKER);
    cut.push(b'\n');
    assert_eq!(capped(&[&exact, b"y\n"]), cut);
}

#[test]
fn a_forwarded_stderr_line_is_never_cut_inside_a_utf8_character() {
    let mut input = vec![b'a'; FORWARDED_LINE_BYTES - 1];
    input.extend_from_slice("\u{e9}\u{e9}".as_bytes());
    let out = capped(&[&input]);
    let mut expected = vec![b'a'; FORWARDED_LINE_BYTES - 1];
    expected.extend_from_slice(TRUNCATION_MARKER);
    assert_eq!(out, expected);
    assert!(std::str::from_utf8(&out).is_ok());
}
