//! JSON-RPC 2.0 client for one sidecar instance.
//!
//! The shell builds every request envelope itself, allocates ids per instance and resolves each
//! pending call from the reply with the same id. A frame that cannot be correlated (unparseable,
//! unknown id, or an oversized line whose id is lost) and the exit of the sidecar reject every
//! outstanding call of the instance.
//!
//! The client is bounded: at most [`Limits::max_in_flight`] calls wait for a reply and at most
//! [`Limits::max_queued_bytes`] of serialized requests wait for the stdin writer; excess calls are
//! rejected before they are queued. A call whose future is dropped, or whose deadline passes, is
//! removed from the pending map at once and a late reply to it is ignored. Disconnect reasons are
//! small fixed values, so rejecting many calls never copies sidecar-controlled text.

use std::collections::{BTreeSet, HashMap};
use std::io;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::oneshot;

use crate::ndjson::Frame;

/// Why a call failed without a reply from the engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Disconnect {
    /// The sidecar wrote a frame that could not be matched to a call (fixed description).
    Uncorrelatable(&'static str),
    /// The sidecar replied with a numeric id that no call is waiting for.
    UnknownId(u64),
    /// The sidecar wrote a line over the size cap.
    OversizedLine,
    /// The sidecar exited.
    Exited,
    /// The sidecar closed its stdout (or reading it failed) while it kept running.
    OutputClosed,
    /// The request could not be written to the sidecar.
    WriteFailed(io::ErrorKind),
}

impl std::fmt::Display for Disconnect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Uncorrelatable(why) => {
                write!(f, "the engine sent an uncorrelatable frame ({why})")
            }
            Self::UnknownId(id) => {
                write!(
                    f,
                    "the engine sent an uncorrelatable frame (unknown id {id})"
                )
            }
            Self::OversizedLine => f.write_str("the engine sent a line over the size cap"),
            Self::Exited => f.write_str("the engine exited"),
            Self::OutputClosed => f.write_str("the engine closed its output"),
            Self::WriteFailed(kind) => write!(f, "the request could not be sent ({kind})"),
        }
    }
}

/// A JSON-RPC error object returned by the engine.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// The outcome of one call.
#[derive(Debug, Clone, PartialEq)]
pub enum CallError {
    /// The engine answered with an error object.
    Engine(RpcError),
    /// The engine answered with a reply that is neither a result nor an error.
    MalformedReply,
    /// The call was rejected without a reply.
    Disconnected(Disconnect),
    /// The call was refused before it was sent: too many calls or bytes are already waiting.
    Busy(&'static str),
    /// No reply arrived before the call's deadline.
    TimedOut,
}

/// A notification from the engine (a JSON-RPC message without an id).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Notification {
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

type Reply = Result<Value, CallError>;

/// How many ids of rejected calls are remembered, so a late reply to one of them is ignored
/// instead of being treated as uncorrelatable.
const ABANDONED_IDS: usize = 4096;

/// Bounds of one client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Calls waiting for a reply.
    pub max_in_flight: usize,
    /// Serialized request bytes waiting for the stdin writer.
    pub max_queued_bytes: usize,
    /// How long a call waits for its reply.
    pub call_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_in_flight: 256,
            max_queued_bytes: 8 * 1024 * 1024,
            call_timeout: Duration::from_secs(120),
        }
    }
}

/// The sending half of the request queue: serialized lines plus a shared byte count.
pub struct Outbox {
    sender: mpsc::Sender<Vec<u8>>,
    queued: Arc<AtomicUsize>,
}

/// The stdin writer's half of the request queue. Taking a line releases its bytes.
pub struct OutboxReceiver {
    receiver: mpsc::Receiver<Vec<u8>>,
    queued: Arc<AtomicUsize>,
}

impl Iterator for OutboxReceiver {
    type Item = Vec<u8>;

    fn next(&mut self) -> Option<Vec<u8>> {
        let line = self.receiver.recv().ok()?;
        self.queued.fetch_sub(line.len(), Ordering::AcqRel);
        Some(line)
    }
}

/// A request queue between an [`RpcClient`] and its stdin writer.
#[must_use]
pub fn outbox() -> (Outbox, OutboxReceiver) {
    let (sender, receiver) = mpsc::channel();
    let queued = Arc::new(AtomicUsize::new(0));
    (
        Outbox {
            sender,
            queued: queued.clone(),
        },
        OutboxReceiver { receiver, queued },
    )
}

struct Pending {
    calls: HashMap<u64, oneshot::Sender<Reply>>,
    /// Ids of calls that were rejected, cancelled or timed out before their reply arrived.
    abandoned: BTreeSet<u64>,
    /// Ids of requests sent without a waiting caller (`engine.shutdown`); their reply is consumed.
    detached: BTreeSet<u64>,
    /// Set once the instance is gone; new calls fail immediately.
    closed: Option<Disconnect>,
}

impl Pending {
    fn abandon(&mut self, id: u64) {
        self.abandoned.insert(id);
        while self.abandoned.len() > ABANDONED_IDS {
            self.abandoned.pop_first();
        }
    }
}

/// The client half of one sidecar instance.
pub struct RpcClient {
    next_id: AtomicU64,
    limits: Limits,
    pending: Mutex<Pending>,
    outbox: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    queued: Arc<AtomicUsize>,
}

/// Removes a call's pending entry when its future is dropped before the reply arrived
/// (cancellation, deadline, or a failed send).
struct PendingGuard<'a> {
    client: &'a RpcClient,
    id: u64,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        let mut pending = self.client.lock_pending();
        if pending.calls.remove(&self.id).is_some() {
            pending.abandon(self.id);
        }
    }
}

impl RpcClient {
    /// A client with the default limits that hands serialized lines to `outbox`.
    #[must_use]
    pub fn new(outbox: Outbox) -> Self {
        Self::with_limits(outbox, Limits::default())
    }

    /// A client with explicit limits.
    #[must_use]
    pub fn with_limits(outbox: Outbox, limits: Limits) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            limits,
            pending: Mutex::new(Pending {
                calls: HashMap::new(),
                abandoned: BTreeSet::new(),
                detached: BTreeSet::new(),
                closed: None,
            }),
            outbox: Mutex::new(Some(outbox.sender)),
            queued: outbox.queued,
        }
    }

    /// Sends a request and waits for its reply, at most until the call deadline.
    ///
    /// # Errors
    ///
    /// Returns the engine's error object, a disconnect if the instance cannot answer, `Busy` if
    /// the client is at its limits, or `TimedOut`.
    pub async fn call(&self, method: &str, params: Option<Value>) -> Reply {
        // Bounds are checked before the request is serialized.
        let (id, receiver) = self.register()?;
        let _guard = PendingGuard { client: self, id };
        self.send_line(envelope(id, method, params))
            .map_err(|error| match error {
                SendError::Disconnected(reason) => CallError::Disconnected(reason),
                SendError::Full => CallError::Busy("too many request bytes are queued"),
            })?;
        match tokio::time::timeout(self.limits.call_timeout, receiver).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(CallError::Disconnected(Disconnect::Exited)),
            Err(_) => Err(CallError::TimedOut),
        }
    }

    fn register(&self) -> Result<(u64, oneshot::Receiver<Reply>), CallError> {
        let mut pending = self.lock_pending();
        if let Some(reason) = pending.closed {
            return Err(CallError::Disconnected(reason));
        }
        if pending.calls.len() >= self.limits.max_in_flight {
            return Err(CallError::Busy("too many calls are waiting for the engine"));
        }
        if self.queued.load(Ordering::Acquire) >= self.limits.max_queued_bytes {
            return Err(CallError::Busy("too many request bytes are queued"));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        pending.calls.insert(id, sender);
        Ok((id, receiver))
    }

    /// Sends a request whose reply nobody waits for (used for shutdown). Its id is registered,
    /// so the reply is consumed instead of being treated as uncorrelatable. It bypasses the
    /// limits: shutdown must get through a busy client.
    ///
    /// # Errors
    ///
    /// Returns an error if the request could not be queued.
    pub fn send_detached(&self, method: &str, params: Option<Value>) -> Result<(), Disconnect> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.lock_pending().detached.insert(id);
        let result =
            self.enqueue(envelope(id, method, params), false)
                .map_err(|error| match error {
                    SendError::Disconnected(reason) => reason,
                    SendError::Full => unreachable!("an unbounded enqueue is never full"),
                });
        if result.is_err() {
            self.lock_pending().detached.remove(&id);
        }
        result
    }

    /// Closes the request channel, which ends the sidecar's stdin once queued writes are done.
    pub fn close_input(&self) {
        self.outbox
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
    }

    /// Number of calls waiting for a reply.
    #[must_use]
    pub fn outstanding(&self) -> usize {
        self.lock_pending().calls.len()
    }

    /// Serialized request bytes waiting for the writer.
    #[must_use]
    pub fn queued_bytes(&self) -> usize {
        self.queued.load(Ordering::Acquire)
    }

    /// Handles one frame from the sidecar. Returns a notification to forward, if any.
    pub fn handle_frame(&self, frame: Frame) -> Option<Notification> {
        let line = match frame {
            Frame::Line(line) => line,
            Frame::Oversized => {
                self.fail_all(Disconnect::OversizedLine);
                return None;
            }
        };
        let Ok(Value::Object(mut message)) = serde_json::from_slice::<Value>(&line) else {
            self.fail_all(Disconnect::Uncorrelatable("unparseable frame"));
            return None;
        };

        if let Some(id) = message.remove("id") {
            // Never format the id itself: it is sidecar-controlled and may be megabytes long.
            let Some(id) = id.as_u64() else {
                self.fail_all(Disconnect::Uncorrelatable("a reply without a numeric id"));
                return None;
            };
            let sender = {
                let mut pending = self.lock_pending();
                if pending.abandoned.remove(&id) {
                    return None;
                }
                if pending.detached.remove(&id) {
                    if message.contains_key("error") {
                        eprintln!("[verdict-shell] the engine rejected a shutdown request");
                    }
                    return None;
                }
                pending.calls.remove(&id)
            };
            let Some(sender) = sender else {
                self.fail_all(Disconnect::UnknownId(id));
                return None;
            };
            let _ = sender.send(reply_from(message));
            return None;
        }

        match message.remove("method") {
            Some(Value::String(method)) => Some(Notification {
                method,
                params: message.remove("params"),
            }),
            _ => {
                self.fail_all(Disconnect::Uncorrelatable("a frame without id or method"));
                None
            }
        }
    }

    /// Rejects every outstanding call.
    pub fn fail_all(&self, reason: Disconnect) {
        let calls: Vec<_> = {
            let mut pending = self.lock_pending();
            let calls: Vec<_> = pending.calls.drain().collect();
            for (id, _) in &calls {
                pending.abandon(*id);
            }
            calls
        };
        for (_, sender) in calls {
            let _ = sender.send(Err(CallError::Disconnected(reason)));
        }
    }

    /// Rejects every outstanding call and every later one: the instance is gone. The first
    /// reason wins.
    pub fn close(&self, reason: Disconnect) {
        let reason = *self.lock_pending().closed.get_or_insert(reason);
        self.close_input();
        self.fail_all(reason);
    }

    /// The reason the client was closed, if it was.
    #[must_use]
    pub fn closed(&self) -> Option<Disconnect> {
        self.lock_pending().closed
    }

    /// Queues a request line if the queued bytes stay within the limit.
    fn send_line(&self, line: Vec<u8>) -> Result<(), SendError> {
        self.enqueue(line, true)
    }

    /// Queues a line. Every increment of `queued` happens under the outbox lock (the writer
    /// only decrements), so the limit check cannot be raced past.
    fn enqueue(&self, line: Vec<u8>, bounded: bool) -> Result<(), SendError> {
        let len = line.len();
        let outbox = self.outbox.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(outbox) = outbox.as_ref() else {
            return Err(SendError::Disconnected(
                self.closed().unwrap_or(Disconnect::Exited),
            ));
        };
        let queued = self.queued.load(Ordering::Acquire);
        if bounded && queued.saturating_add(len) > self.limits.max_queued_bytes {
            return Err(SendError::Full);
        }
        self.queued.fetch_add(len, Ordering::AcqRel);
        outbox.send(line).map_err(|_| {
            self.queued.fetch_sub(len, Ordering::AcqRel);
            SendError::Disconnected(Disconnect::WriteFailed(io::ErrorKind::BrokenPipe))
        })
    }

    fn lock_pending(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

enum SendError {
    Disconnected(Disconnect),
    Full,
}

/// Builds one NDJSON request line.
fn envelope(id: u64, method: &str, params: Option<Value>) -> Vec<u8> {
    let mut request = Map::new();
    request.insert("jsonrpc".into(), "2.0".into());
    request.insert("id".into(), id.into());
    request.insert("method".into(), method.into());
    if let Some(params) = params.filter(|params| !params.is_null()) {
        request.insert("params".into(), params);
    }
    let mut line = serde_json::to_vec(&Value::Object(request)).expect("JSON values serialize");
    line.push(b'\n');
    line
}

fn reply_from(mut message: Map<String, Value>) -> Reply {
    if let Some(result) = message.remove("result") {
        return Ok(result);
    }
    let Some(Value::Object(mut error)) = message.remove("error") else {
        return Err(CallError::MalformedReply);
    };
    Err(CallError::Engine(RpcError {
        code: error.get("code").and_then(Value::as_i64).unwrap_or(-32_603),
        message: match error.remove("message") {
            Some(Value::String(message)) => message,
            _ => "engine error".into(),
        },
        data: error.remove("data"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    fn new_client() -> (Arc<RpcClient>, OutboxReceiver) {
        new_client_with(Limits::default())
    }

    fn new_client_with(limits: Limits) -> (Arc<RpcClient>, OutboxReceiver) {
        let (sender, receiver) = outbox();
        (Arc::new(RpcClient::with_limits(sender, limits)), receiver)
    }

    fn sent(receiver: &mut OutboxReceiver) -> Value {
        let line = receiver.next().unwrap();
        assert_eq!(line.last(), Some(&b'\n'));
        serde_json::from_slice(&line).unwrap()
    }

    fn line(value: &Value) -> Frame {
        Frame::Line(serde_json::to_vec(value).unwrap())
    }

    async fn settle() {
        tokio::task::yield_now().await;
    }

    #[tokio::test]
    async fn builds_the_envelope_and_allocates_ids_per_instance() {
        let (client, mut outbox) = new_client();
        let first = start_call(&client, "engine.ping", None).await;
        assert_eq!(
            sent(&mut outbox),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "engine.ping" })
        );
        client.handle_frame(line(
            &json!({ "jsonrpc": "2.0", "id": 1, "result": { "pong": true } }),
        ));
        assert_eq!(first.await.unwrap(), Ok(json!({ "pong": true })));

        let second = start_call(&client, "engine.echo", Some(json!({ "a": 1 }))).await;
        let request = sent(&mut outbox);
        assert_eq!(request["id"], 2);
        assert_eq!(request["params"], json!({ "a": 1 }));
        client.handle_frame(line(&json!({ "id": 2, "result": null })));
        assert_eq!(second.await.unwrap(), Ok(Value::Null));

        let (other_instance, mut other_outbox) = new_client();
        let _third = start_call(&other_instance, "engine.ping", None).await;
        assert_eq!(sent(&mut other_outbox)["id"], 1);
    }

    async fn start_call(
        client: &Arc<RpcClient>,
        method: &'static str,
        params: Option<Value>,
    ) -> tokio::task::JoinHandle<Reply> {
        let before = client.outstanding();
        let handle = tokio::spawn({
            let client = client.clone();
            async move { client.call(method, params).await }
        });
        while client.outstanding() == before {
            settle().await;
        }
        handle
    }

    /// Starts `count` calls and returns their handles once all are registered.
    async fn start_calls(
        client: &Arc<RpcClient>,
        count: usize,
    ) -> Vec<tokio::task::JoinHandle<Reply>> {
        let before = client.outstanding();
        let handles: Vec<_> = (0..count)
            .map(|index| {
                let client = client.clone();
                tokio::spawn(async move {
                    client
                        .call("engine.echo", Some(json!({ "index": index })))
                        .await
                })
            })
            .collect();
        while client.outstanding() < before + count {
            settle().await;
        }
        handles
    }

    #[tokio::test]
    async fn replies_are_matched_by_id_in_any_order() {
        let (client, mut outbox) = new_client();
        let handles = start_calls(&client, 3).await;
        let requests: Vec<Value> = (0..3).map(|_| sent(&mut outbox)).collect();

        for request in requests.iter().rev() {
            let index = request["params"]["index"].clone();
            client.handle_frame(line(
                &json!({ "jsonrpc": "2.0", "id": request["id"], "result": { "index": index } }),
            ));
        }
        for (index, handle) in handles.into_iter().enumerate() {
            assert_eq!(handle.await.unwrap(), Ok(json!({ "index": index })));
        }
    }

    #[tokio::test]
    async fn an_engine_error_rejects_only_its_call() {
        let (client, mut outbox) = new_client();
        let failing = start_call(&client, "engine.echo", None).await;
        let failing_id = sent(&mut outbox)["id"].clone();
        let passing = start_call(&client, "engine.echo", None).await;
        let passing_id = sent(&mut outbox)["id"].clone();

        client.handle_frame(line(&json!({ "id": failing_id, "error": { "code": -32602, "message": "bad params", "data": { "path": ["x"] } } })));
        assert_eq!(client.outstanding(), 1);
        client.handle_frame(line(&json!({ "id": passing_id, "result": "ok" })));

        assert_eq!(
            failing.await.unwrap(),
            Err(CallError::Engine(RpcError {
                code: -32602,
                message: "bad params".into(),
                data: Some(json!({ "path": ["x"] })),
            }))
        );
        assert_eq!(passing.await.unwrap(), Ok(json!("ok")));
    }

    async fn assert_all_rejected(frame: Frame, expected: Disconnect) {
        let (client, _outbox) = new_client();
        let handles = start_calls(&client, 3).await;
        assert_eq!(client.handle_frame(frame), None);
        assert_eq!(client.outstanding(), 0);
        for handle in handles {
            assert_eq!(
                handle.await.unwrap(),
                Err(CallError::Disconnected(expected))
            );
        }
    }

    #[tokio::test]
    async fn an_unparseable_frame_rejects_every_outstanding_call() {
        assert_all_rejected(
            Frame::Line(b"not json".to_vec()),
            Disconnect::Uncorrelatable("unparseable frame"),
        )
        .await;
    }

    #[tokio::test]
    async fn an_unknown_id_rejects_every_outstanding_call() {
        assert_all_rejected(
            line(&json!({ "jsonrpc": "2.0", "id": 9999, "result": 1 })),
            Disconnect::UnknownId(9999),
        )
        .await;
        assert_all_rejected(
            line(&json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" } })),
            Disconnect::Uncorrelatable("a reply without a numeric id"),
        )
        .await;
    }

    #[tokio::test]
    async fn a_huge_non_numeric_id_yields_a_fixed_small_diagnostic() {
        let huge = "i".repeat(4 * 1024 * 1024);
        let (client, _outbox) = new_client();
        let handles = start_calls(&client, 50).await;
        client.handle_frame(line(&json!({ "jsonrpc": "2.0", "id": huge, "result": 1 })));
        for handle in handles {
            let Err(CallError::Disconnected(reason)) = handle.await.unwrap() else {
                panic!("the call was not rejected");
            };
            assert_eq!(
                reason,
                Disconnect::Uncorrelatable("a reply without a numeric id")
            );
            assert!(reason.to_string().len() < 128, "{reason}");
        }
        assert!(size_of::<Disconnect>() <= 24, "the reason is a small value");
    }

    #[tokio::test]
    async fn an_oversized_line_rejects_every_outstanding_call() {
        assert_all_rejected(Frame::Oversized, Disconnect::OversizedLine).await;
    }

    #[tokio::test]
    async fn the_exit_of_the_sidecar_rejects_every_call_including_later_ones() {
        let (client, _outbox) = new_client();
        let handles = start_calls(&client, 3).await;
        client.close(Disconnect::Exited);
        for handle in handles {
            assert_eq!(
                handle.await.unwrap(),
                Err(CallError::Disconnected(Disconnect::Exited))
            );
        }
        assert_eq!(
            client.call("engine.ping", None).await,
            Err(CallError::Disconnected(Disconnect::Exited))
        );
    }

    #[tokio::test]
    async fn a_late_reply_to_a_rejected_call_is_ignored() {
        let (client, mut outbox) = new_client();
        let rejected = start_call(&client, "engine.echo", None).await;
        let rejected_id = sent(&mut outbox)["id"].clone();
        client.handle_frame(Frame::Oversized);
        assert!(rejected.await.unwrap().is_err());

        let live = start_call(&client, "engine.echo", None).await;
        let live_id = sent(&mut outbox)["id"].clone();
        assert_eq!(
            client.handle_frame(line(&json!({ "id": rejected_id, "result": 1 }))),
            None
        );
        assert_eq!(
            client.outstanding(),
            1,
            "the late reply did not reject the live call"
        );
        client.handle_frame(line(&json!({ "id": live_id, "result": 2 })));
        assert_eq!(live.await.unwrap(), Ok(json!(2)));
    }

    #[tokio::test]
    async fn calls_beyond_the_in_flight_limit_are_rejected_before_they_are_queued() {
        let limits = Limits {
            max_in_flight: 4,
            ..Limits::default()
        };
        let (client, mut outbox) = new_client_with(limits);
        let handles = start_calls(&client, 4).await;
        let queued = client.queued_bytes();
        assert_eq!(
            client.call("engine.echo", None).await,
            Err(CallError::Busy("too many calls are waiting for the engine"))
        );
        assert_eq!(client.outstanding(), 4);
        assert_eq!(client.queued_bytes(), queued, "nothing was queued");

        let requests: Vec<Value> = (0..4).map(|_| sent(&mut outbox)).collect();
        assert_eq!(client.queued_bytes(), 0);
        for request in &requests {
            client.handle_frame(line(&json!({ "id": request["id"], "result": 0 })));
        }
        for handle in handles {
            assert_eq!(handle.await.unwrap(), Ok(json!(0)));
        }
        assert_eq!(client.outstanding(), 0);
    }

    #[tokio::test]
    async fn a_stalled_writer_bounds_the_queued_bytes() {
        let limits = Limits {
            max_queued_bytes: 4096,
            ..Limits::default()
        };
        // Nobody drains the outbox: the sidecar's stdin is stalled.
        let (client, _outbox) = new_client_with(limits);
        let blob = "x".repeat(1000);
        let mut accepted = Vec::new();
        let rejected = loop {
            let handle = tokio::spawn({
                let client = client.clone();
                let blob = blob.clone();
                async move {
                    client
                        .call("engine.echo", Some(json!({ "blob": blob })))
                        .await
                }
            });
            for _ in 0..64 {
                settle().await;
            }
            if handle.is_finished() {
                break handle.await.unwrap();
            }
            accepted.push(handle);
            assert!(accepted.len() < 16, "the queue never filled up");
        };
        assert_eq!(
            rejected,
            Err(CallError::Busy("too many request bytes are queued"))
        );
        assert!(client.queued_bytes() <= 4096);
        assert_eq!(
            client.outstanding(),
            accepted.len(),
            "the rejected call left no entry"
        );
    }

    #[tokio::test]
    async fn a_cancelled_call_leaves_no_pending_entry_and_its_late_reply_is_ignored() {
        let (client, mut outbox) = new_client();
        let cancelled = start_call(&client, "engine.echo", None).await;
        let cancelled_id = sent(&mut outbox)["id"].clone();
        let live = start_call(&client, "engine.echo", None).await;
        let live_id = sent(&mut outbox)["id"].clone();

        cancelled.abort();
        assert!(cancelled.await.unwrap_err().is_cancelled());
        assert_eq!(client.outstanding(), 1);

        client.handle_frame(line(&json!({ "id": cancelled_id, "result": 1 })));
        assert_eq!(client.outstanding(), 1, "the late reply rejected nothing");
        client.handle_frame(line(&json!({ "id": live_id, "result": 2 })));
        assert_eq!(live.await.unwrap(), Ok(json!(2)));
    }

    #[tokio::test]
    async fn a_call_past_its_deadline_times_out_and_leaves_no_pending_entry() {
        let limits = Limits {
            call_timeout: Duration::from_millis(50),
            ..Limits::default()
        };
        let (client, mut outbox) = new_client_with(limits);
        assert_eq!(
            client.call("engine.echo", None).await,
            Err(CallError::TimedOut)
        );
        assert_eq!(client.outstanding(), 0);
        let late_id = sent(&mut outbox)["id"].clone();

        let live = start_call(&client, "engine.echo", None).await;
        let live_id = sent(&mut outbox)["id"].clone();
        client.handle_frame(line(&json!({ "id": late_id, "result": 1 })));
        assert_eq!(client.outstanding(), 1, "the late reply rejected nothing");
        client.handle_frame(line(&json!({ "id": live_id, "result": 2 })));
        assert_eq!(live.await.unwrap(), Ok(json!(2)));
    }

    #[tokio::test]
    async fn the_shutdown_reply_is_consumed_without_rejecting_other_calls() {
        let (client, mut outbox) = new_client();
        let live = start_call(&client, "engine.echo", None).await;
        let live_id = sent(&mut outbox)["id"].clone();
        client
            .send_detached("engine.shutdown", Some(json!({})))
            .unwrap();
        let shutdown = sent(&mut outbox);
        assert_eq!(shutdown["method"], "engine.shutdown");

        client.handle_frame(line(
            &json!({ "jsonrpc": "2.0", "id": shutdown["id"], "result": { "ok": true } }),
        ));
        assert_eq!(client.outstanding(), 1, "the live call is still pending");
        // A second reply with the same id is no longer expected.
        client.handle_frame(line(&json!({ "id": live_id, "result": "done" })));
        assert_eq!(live.await.unwrap(), Ok(json!("done")));
    }

    #[test]
    fn notifications_are_returned_for_forwarding() {
        let (client, _outbox) = new_client();
        assert_eq!(
            client.handle_frame(line(
                &json!({ "jsonrpc": "2.0", "method": "run.event", "params": { "seq": 1 } })
            )),
            Some(Notification {
                method: "run.event".into(),
                params: Some(json!({ "seq": 1 })),
            })
        );
    }
}
