//! Supervisor tests against the fixture sidecar (`tests/fixtures/sidecar.mjs`, run on the host
//! `node`).

use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::*;
use crate::test_support::{ProcessWatch, fixture, node};

const TIMEOUT: Duration = Duration::from_secs(20);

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
        command: SidecarCommand {
            program: node(),
            args,
            cwd: None,
        },
        backoff: Backoff {
            initial: Duration::from_millis(50),
            max: Duration::from_millis(200),
            max_crashes: 3,
            window: Duration::from_secs(60),
        },
        shutdown_timeout: Duration::from_secs(5),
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
    assert_eq!(first, disconnected(reason.clone()));
    assert_eq!(second, disconnected(reason.clone()));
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
        Disconnect::Uncorrelatable("unparseable frame".into()),
    )
    .await;
}

#[tokio::test]
async fn an_unknown_id_from_the_sidecar_rejects_every_outstanding_call() {
    outstanding_calls_fail_on(
        "fixture.unknownId",
        json!({}),
        Disconnect::Uncorrelatable("unknown id 987654".into()),
    )
    .await;
}

#[tokio::test]
async fn a_sidecar_line_over_8_mib_is_discarded_and_rejects_every_outstanding_call() {
    let bytes = crate::ndjson::MAX_LINE_BYTES + 1024 * 1024;
    outstanding_calls_fail_on(
        "fixture.oversize",
        json!({ "bytes": bytes }),
        Disconnect::OversizedLine(bytes as u64),
    )
    .await;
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

#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_unrelated_child_of_the_shell_survives_an_engine_restart() {
    let mut unrelated = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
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
        "the sidecar's group survived"
    );
    assert!(
        unrelated.try_wait().unwrap().is_none(),
        "an unrelated child of the shell was killed"
    );

    supervisor.shutdown();
    assert!(unrelated.try_wait().unwrap().is_none());
    unrelated.kill().unwrap();
    unrelated.wait().unwrap();
}

/// The real round trip: the development sidecar (host `node` + `packages/cli/dist/main.js
/// engine --stdio`) answers `engine.ping` through the shell's supervisor and envelope, and
/// shuts down cleanly on `engine.shutdown`. Needs the workspace build (`pnpm typecheck`).
#[tokio::test]
async fn the_development_sidecar_answers_ping_and_shuts_down() {
    let config = SupervisorConfig::development();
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
}
