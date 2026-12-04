//! JSON-RPC 2.0 client for one sidecar instance.
//!
//! The shell builds every request envelope itself, allocates ids per instance and resolves each
//! pending call from the reply with the same id. A frame that cannot be correlated (unparseable,
//! unknown id, or an oversized line whose id is lost) and the exit of the sidecar reject every
//! outstanding call of the instance.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError, mpsc};

use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::oneshot;

use crate::ndjson::Frame;

/// Why a call failed without a reply from the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Disconnect {
    /// The sidecar wrote a frame that could not be matched to a call.
    Uncorrelatable(String),
    /// The sidecar wrote a line over the size cap.
    OversizedLine(u64),
    /// The sidecar exited or closed its output.
    Exited,
    /// The request could not be written to the sidecar.
    WriteFailed(String),
}

impl std::fmt::Display for Disconnect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Uncorrelatable(why) => {
                write!(f, "the engine sent an uncorrelatable frame ({why})")
            }
            Self::OversizedLine(len) => write!(f, "the engine sent a {len}-byte line over the cap"),
            Self::Exited => f.write_str("the engine exited"),
            Self::WriteFailed(why) => write!(f, "the request could not be sent ({why})"),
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

struct Pending {
    calls: HashMap<u64, oneshot::Sender<Reply>>,
    /// Ids of calls that were rejected before their reply arrived.
    abandoned: BTreeSet<u64>,
    /// Set once the instance is gone; new calls fail immediately.
    closed: Option<Disconnect>,
}

/// The client half of one sidecar instance.
pub struct RpcClient {
    next_id: AtomicU64,
    pending: Mutex<Pending>,
    outbox: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
}

impl RpcClient {
    /// A client that hands serialized lines (with their trailing newline) to `outbox`.
    #[must_use]
    pub fn new(outbox: mpsc::Sender<Vec<u8>>) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            pending: Mutex::new(Pending {
                calls: HashMap::new(),
                abandoned: BTreeSet::new(),
                closed: None,
            }),
            outbox: Mutex::new(Some(outbox)),
        }
    }

    /// Sends a request and waits for its reply.
    ///
    /// # Errors
    ///
    /// Returns the engine's error object, or a disconnect if the instance cannot answer.
    pub async fn call(&self, method: &str, params: Option<Value>) -> Reply {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let line = envelope(id, method, params);
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.lock_pending();
            if let Some(reason) = &pending.closed {
                return Err(CallError::Disconnected(reason.clone()));
            }
            pending.calls.insert(id, sender);
        }
        if let Err(reason) = self.send_line(line) {
            self.lock_pending().calls.remove(&id);
            return Err(CallError::Disconnected(reason));
        }
        receiver
            .await
            .unwrap_or(Err(CallError::Disconnected(Disconnect::Exited)))
    }

    /// Sends a notification-style request whose reply nobody waits for (used for shutdown).
    ///
    /// # Errors
    ///
    /// Returns an error if the request could not be queued.
    pub fn send_detached(&self, method: &str, params: Option<Value>) -> Result<(), Disconnect> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.send_line(envelope(id, method, params))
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

    /// Handles one frame from the sidecar. Returns a notification to forward, if any.
    pub fn handle_frame(&self, frame: Frame) -> Option<Notification> {
        let line = match frame {
            Frame::Line(line) => line,
            Frame::Oversized { len } => {
                self.fail_all(&Disconnect::OversizedLine(len));
                return None;
            }
        };
        let Ok(Value::Object(mut message)) = serde_json::from_slice::<Value>(&line) else {
            self.fail_all(&Disconnect::Uncorrelatable("unparseable frame".into()));
            return None;
        };

        if let Some(id) = message.remove("id") {
            let sender = {
                let mut pending = self.lock_pending();
                match id.as_u64() {
                    Some(id) if pending.abandoned.remove(&id) => return None,
                    Some(id) => pending.calls.remove(&id),
                    None => None,
                }
            };
            let Some(sender) = sender else {
                self.fail_all(&Disconnect::Uncorrelatable(format!("unknown id {id}")));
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
                self.fail_all(&Disconnect::Uncorrelatable(
                    "frame without id or method".into(),
                ));
                None
            }
        }
    }

    /// Rejects every outstanding call.
    pub fn fail_all(&self, reason: &Disconnect) {
        let calls: Vec<_> = {
            let mut pending = self.lock_pending();
            let calls: Vec<_> = pending.calls.drain().collect();
            pending.abandoned.extend(calls.iter().map(|(id, _)| *id));
            while pending.abandoned.len() > ABANDONED_IDS {
                pending.abandoned.pop_first();
            }
            calls
        };
        for (_, sender) in calls {
            let _ = sender.send(Err(CallError::Disconnected(reason.clone())));
        }
    }

    /// Rejects every outstanding call and every later one: the instance is gone.
    pub fn close(&self, reason: &Disconnect) {
        self.lock_pending().closed = Some(reason.clone());
        self.close_input();
        self.fail_all(reason);
    }

    fn send_line(&self, line: Vec<u8>) -> Result<(), Disconnect> {
        let outbox = self.outbox.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(outbox) = outbox.as_ref() else {
            return Err(Disconnect::Exited);
        };
        outbox
            .send(line)
            .map_err(|_| Disconnect::WriteFailed("the writer is closed".into()))
    }

    fn lock_pending(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }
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

    fn new_client() -> (Arc<RpcClient>, mpsc::Receiver<Vec<u8>>) {
        let (sender, receiver) = mpsc::channel();
        (Arc::new(RpcClient::new(sender)), receiver)
    }

    fn sent(receiver: &mpsc::Receiver<Vec<u8>>) -> Value {
        let line = receiver.recv().unwrap();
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
        let (client, outbox) = new_client();
        let first = start_call(&client, "engine.ping", None).await;
        assert_eq!(
            sent(&outbox),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "engine.ping" })
        );
        client.handle_frame(line(
            &json!({ "jsonrpc": "2.0", "id": 1, "result": { "pong": true } }),
        ));
        assert_eq!(first.await.unwrap(), Ok(json!({ "pong": true })));

        let second = start_call(&client, "engine.echo", Some(json!({ "a": 1 }))).await;
        let request = sent(&outbox);
        assert_eq!(request["id"], 2);
        assert_eq!(request["params"], json!({ "a": 1 }));
        client.handle_frame(line(&json!({ "id": 2, "result": null })));
        assert_eq!(second.await.unwrap(), Ok(Value::Null));

        let (other_instance, other_outbox) = new_client();
        let _third = start_call(&other_instance, "engine.ping", None).await;
        assert_eq!(sent(&other_outbox)["id"], 1);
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
        while client.outstanding() < count {
            settle().await;
        }
        handles
    }

    #[tokio::test]
    async fn replies_are_matched_by_id_in_any_order() {
        let (client, outbox) = new_client();
        let handles = start_calls(&client, 3).await;
        let requests: Vec<Value> = (0..3).map(|_| sent(&outbox)).collect();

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
        let (client, outbox) = new_client();
        let failing = start_call(&client, "engine.echo", None).await;
        let failing_id = sent(&outbox)["id"].clone();
        let passing = start_call(&client, "engine.echo", None).await;
        let passing_id = sent(&outbox)["id"].clone();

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
                Err(CallError::Disconnected(expected.clone()))
            );
        }
    }

    #[tokio::test]
    async fn an_unparseable_frame_rejects_every_outstanding_call() {
        assert_all_rejected(
            Frame::Line(b"not json".to_vec()),
            Disconnect::Uncorrelatable("unparseable frame".into()),
        )
        .await;
    }

    #[tokio::test]
    async fn an_unknown_id_rejects_every_outstanding_call() {
        assert_all_rejected(
            line(&json!({ "jsonrpc": "2.0", "id": 9999, "result": 1 })),
            Disconnect::Uncorrelatable("unknown id 9999".into()),
        )
        .await;
        assert_all_rejected(
            line(&json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" } })),
            Disconnect::Uncorrelatable("unknown id null".into()),
        )
        .await;
    }

    #[tokio::test]
    async fn an_oversized_line_rejects_every_outstanding_call() {
        assert_all_rejected(
            Frame::Oversized { len: 9 << 20 },
            Disconnect::OversizedLine(9 << 20),
        )
        .await;
    }

    #[tokio::test]
    async fn the_exit_of_the_sidecar_rejects_every_call_including_later_ones() {
        let (client, _outbox) = new_client();
        let handles = start_calls(&client, 3).await;
        client.close(&Disconnect::Exited);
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
        let (client, outbox) = new_client();
        let rejected = start_call(&client, "engine.echo", None).await;
        let rejected_id = sent(&outbox)["id"].clone();
        client.handle_frame(Frame::Oversized { len: 1 });
        assert!(rejected.await.unwrap().is_err());

        let live = start_call(&client, "engine.echo", None).await;
        let live_id = sent(&outbox)["id"].clone();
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
