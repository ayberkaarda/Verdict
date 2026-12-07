//! The checks behind the `engine_call` command, independent of the Tauri runtime.
//!
//! Order: caller (webview and origin), method allowlist, request size, then either a shell-local
//! handler or the sidecar. The shell does not interpret engine params.

use std::future::Future;
use std::io::{self, Write};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::Url;

use crate::allowlist::{Allowlist, Exposure};
use crate::caller::{AllowedOrigins, validate_caller};
use crate::probe_confirm::{
    CONFIRM_QUESTION, ConfirmQuestionParams, ConfirmationGate, ENGINE_CONFIRM_QUESTION,
    ENGINE_PENDING_QUESTION, ENGINE_START_WITH_PROBES, ProbeConfirmer, START_WITH_PROBES,
    StartWithProbesParams, pending_upstreams,
};
use crate::rpc::{CallError, RpcError};
use crate::shell_local::{PICK_FOLDER, PickFolderParams};

/// Maximum size of one renderer request, measured as its complete serialized form
/// `{"method":…,"params":…}` (see [`request_size`]): 1 MiB.
pub const MAX_REQUEST_BYTES: usize = 1024 * 1024;

/// Error categories returned to the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    ForbiddenCaller,
    MethodNotAllowed,
    RequestTooLarge,
    InvalidParams,
    EngineUnavailable,
    EngineDisconnected,
    /// Too many calls or request bytes are already waiting for the engine.
    EngineBusy,
    /// The engine did not answer before the call's deadline.
    EngineTimeout,
    EngineError,
    ShellError,
}

/// The error value an `engine_call` invoke rejects with.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCallError {
    pub code: ErrorCode,
    pub message: String,
    /// The engine's JSON-RPC error, for `engine_error`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<RpcError>,
}

impl EngineCallError {
    #[must_use]
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            engine: None,
        }
    }
}

impl From<CallError> for EngineCallError {
    fn from(error: CallError) -> Self {
        match error {
            CallError::Engine(engine) => Self {
                code: ErrorCode::EngineError,
                message: engine.message.clone(),
                engine: Some(engine),
            },
            CallError::MalformedReply => Self::new(
                ErrorCode::EngineDisconnected,
                "the engine sent a reply without result or error",
            ),
            CallError::Disconnected(reason) => {
                Self::new(ErrorCode::EngineDisconnected, reason.to_string())
            }
            CallError::Busy(why) => Self::new(ErrorCode::EngineBusy, why),
            CallError::TimedOut => Self::new(
                ErrorCode::EngineTimeout,
                "the engine did not answer in time",
            ),
        }
    }
}

/// Forwards an allowed method to the engine sidecar.
pub trait Forwarder: Send + Sync {
    fn forward(
        &self,
        method: &str,
        params: Option<Value>,
    ) -> impl Future<Output = Result<Value, EngineCallError>> + Send;
}

impl<T: Forwarder> Forwarder for std::sync::Arc<T> {
    fn forward(
        &self,
        method: &str,
        params: Option<Value>,
    ) -> impl Future<Output = Result<Value, EngineCallError>> + Send {
        T::forward(self, method, params)
    }
}

/// Opens the native folder picker. Returns the chosen path, or `None` if cancelled.
pub trait FolderPicker: Send + Sync {
    fn pick_folder(
        &self,
        params: PickFolderParams,
    ) -> impl Future<Output = Result<Option<String>, EngineCallError>> + Send;
}

/// Who is calling.
#[derive(Debug, Clone, Copy)]
pub struct Caller<'a> {
    pub webview_label: &'a str,
    pub window_label: &'a str,
    pub url: Option<&'a Url>,
}

/// Everything `engine_call` needs to decide and route a call.
pub struct Dispatcher<F, P, C> {
    pub allowlist: Allowlist,
    pub origins: AllowedOrigins,
    pub forwarder: F,
    pub picker: P,
    /// The native probe confirmation (SPEC §4.3): the only way a probe grant reaches the engine.
    pub confirmer: C,
    /// One probe confirmation at a time.
    pub confirmations: ConfirmationGate,
}

impl<F: Forwarder, P: FolderPicker, C: ProbeConfirmer> Dispatcher<F, P, C> {
    /// Validates and routes one renderer call.
    ///
    /// # Errors
    ///
    /// Returns a rejection from one of the checks, or the error of the call itself.
    pub async fn dispatch(
        &self,
        caller: Caller<'_>,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, EngineCallError> {
        validate_caller(
            caller.webview_label,
            caller.window_label,
            caller.url,
            &self.origins,
        )
        .map_err(|rejection| {
            log_rejection(method, &rejection.to_string());
            EngineCallError::new(ErrorCode::ForbiddenCaller, rejection.to_string())
        })?;

        let Some(exposure) = self.allowlist.exposure(method) else {
            log_rejection(method, "method not in the allowlist");
            return Err(EngineCallError::new(
                ErrorCode::MethodNotAllowed,
                format!("{method} is not an allowed method"),
            ));
        };

        let size = request_size(method, params.as_ref());
        if size > MAX_REQUEST_BYTES {
            log_rejection(method, "request over the size cap");
            return Err(EngineCallError::new(
                ErrorCode::RequestTooLarge,
                format!("the request is {size} bytes; the limit is {MAX_REQUEST_BYTES}"),
            ));
        }

        match exposure {
            Exposure::Renderer => self.forwarder.forward(method, params).await,
            Exposure::ShellLocal => self.shell_local(method, params.as_ref()).await,
            Exposure::Internal => unreachable!("internal methods are never in the allowlist"),
        }
    }

    async fn shell_local(
        &self,
        method: &str,
        params: Option<&Value>,
    ) -> Result<Value, EngineCallError> {
        match method {
            PICK_FOLDER => {
                let params = PickFolderParams::parse(params).map_err(|message| {
                    log_rejection(method, &message);
                    EngineCallError::new(ErrorCode::InvalidParams, message)
                })?;
                let path = self.picker.pick_folder(params).await?;
                Ok(json!({ "path": path }))
            }
            CONFIRM_QUESTION => {
                let params = ConfirmQuestionParams::parse(params).map_err(|message| {
                    log_rejection(method, &message);
                    EngineCallError::new(ErrorCode::InvalidParams, message)
                })?;
                // The engine's own record of the question: it must still be pending, and its
                // known proxy upstreams are shown in the dialog.
                let pending = self
                    .forwarder
                    .forward(ENGINE_PENDING_QUESTION, Some(params.engine_params()))
                    .await?;
                let upstreams = pending_upstreams(&pending, &params.origin).map_err(|message| {
                    log_rejection(method, &message);
                    EngineCallError::new(ErrorCode::ShellError, message)
                })?;
                let Some(upstreams) = upstreams else {
                    // Nothing to authorise: the run no longer waits, so no dialog is shown.
                    return Ok(json!({ "confirmed": true, "accepted": false }));
                };
                if !self.confirm(method, params.prompt(upstreams)).await? {
                    return Ok(json!({ "confirmed": false, "accepted": false }));
                }
                let reply = self
                    .forwarder
                    .forward(ENGINE_CONFIRM_QUESTION, Some(params.engine_params()))
                    .await?;
                let accepted = reply.get("accepted").and_then(Value::as_bool) == Some(true);
                Ok(json!({ "confirmed": true, "accepted": accepted }))
            }
            START_WITH_PROBES => {
                let params = StartWithProbesParams::parse(params).map_err(|message| {
                    log_rejection(method, &message);
                    EngineCallError::new(ErrorCode::InvalidParams, message)
                })?;
                if !self.confirm(method, params.prompt()).await? {
                    return Ok(json!({
                        "ok": false,
                        "code": "not_confirmed",
                        "message": "The probe authorisation was not confirmed; no run was started.",
                    }));
                }
                self.forwarder
                    .forward(ENGINE_START_WITH_PROBES, Some(params.engine_params))
                    .await
            }
            _ => Err(EngineCallError::new(
                ErrorCode::MethodNotAllowed,
                format!("{method} is not handled by this shell"),
            )),
        }
    }
}

impl<F: Forwarder, P: FolderPicker, C: ProbeConfirmer> Dispatcher<F, P, C> {
    /// Shows the native confirmation; `true` only for an explicit "Authorise". Refused while
    /// another confirmation is open.
    async fn confirm(
        &self,
        method: &str,
        prompt: crate::probe_confirm::ProbePrompt,
    ) -> Result<bool, EngineCallError> {
        let Some(_ticket) = self.confirmations.try_open() else {
            log_rejection(method, "another probe confirmation is open");
            return Err(EngineCallError::new(
                ErrorCode::ShellError,
                "another probe confirmation is already open",
            ));
        };
        self.confirmer.confirm(prompt).await
    }
}

fn log_rejection(method: &str, reason: &str) {
    let method: String = method.chars().take(128).collect();
    eprintln!("[verdict-shell] engine_call {method:?} rejected: {reason}");
}

/// Size of the complete renderer request, serialized as compact JSON
/// `{"method":<method>,"params":<params>}` (`params` omitted when absent), measured without
/// allocating a copy.
#[must_use]
pub fn request_size(method: &str, params: Option<&Value>) -> usize {
    #[derive(Serialize)]
    struct Request<'a> {
        method: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        params: Option<&'a Value>,
    }
    struct Counter(usize);
    impl Write for Counter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 += buf.len();
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut counter = Counter(0);
    serde_json::to_writer(&mut counter, &Request { method, params }).expect("counting never fails");
    counter.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::probe_confirm::{ProbePrompt, ProbeRun};
    use std::sync::Mutex;

    const METHODS: &str = r#"[
        { "name": "engine.ping", "exposure": "renderer" },
        { "name": "engine.shutdown", "exposure": "internal" },
        { "name": "engine.run.startWithProbes", "exposure": "internal" },
        { "name": "engine.run.probeAuthorisation.confirm", "exposure": "internal" },
        { "name": "engine.run.probeAuthorisation.pending", "exposure": "internal" },
        { "name": "shell.pickFolder", "exposure": "shell-local" },
        { "name": "shell.probeAuthorisation.confirm", "exposure": "shell-local" },
        { "name": "shell.run.startWithProbes", "exposure": "shell-local" }
    ]"#;

    #[derive(Default)]
    struct RecordingForwarder(Mutex<Vec<(String, Option<Value>)>>);

    impl Forwarder for RecordingForwarder {
        async fn forward(
            &self,
            method: &str,
            params: Option<Value>,
        ) -> Result<Value, EngineCallError> {
            self.0
                .lock()
                .unwrap()
                .push((method.to_owned(), params.clone()));
            Ok(match method {
                ENGINE_CONFIRM_QUESTION => json!({ "accepted": true }),
                // Run "42" waits for a proxied origin; any other run waits for nothing.
                ENGINE_PENDING_QUESTION => {
                    match params.as_ref().map(|p| (&p["runId"], &p["origin"])) {
                        Some((Value::String(run), origin)) if run == "42" => json!({
                            "request": {
                                "origin": origin,
                                "kind": "attached",
                                "upstreams": ["https://api.staging.example"],
                            }
                        }),
                        _ => json!({ "request": null }),
                    }
                }
                ENGINE_START_WITH_PROBES => json!({ "ok": true, "runId": "9" }),
                _ => json!({ "pong": true }),
            })
        }
    }

    #[derive(Default)]
    struct RecordingPicker(Mutex<Vec<PickFolderParams>>);

    impl FolderPicker for RecordingPicker {
        async fn pick_folder(
            &self,
            params: PickFolderParams,
        ) -> Result<Option<String>, EngineCallError> {
            self.0.lock().unwrap().push(params);
            Ok(Some("/projects/shop".into()))
        }
    }

    /// The native dialog's stand-in: records each prompt and answers with `authorise`.
    #[derive(Default)]
    struct RecordingConfirmer {
        prompts: Mutex<Vec<ProbePrompt>>,
        authorise: std::sync::atomic::AtomicBool,
    }

    impl ProbeConfirmer for RecordingConfirmer {
        async fn confirm(&self, prompt: ProbePrompt) -> Result<bool, EngineCallError> {
            self.prompts.lock().unwrap().push(prompt);
            Ok(self.authorise.load(std::sync::atomic::Ordering::SeqCst))
        }
    }

    type TestDispatcher = Dispatcher<RecordingForwarder, RecordingPicker, RecordingConfirmer>;

    fn dispatcher() -> TestDispatcher {
        Dispatcher {
            allowlist: Allowlist::from_json(METHODS).unwrap(),
            origins: AllowedOrigins::production(),
            forwarder: RecordingForwarder::default(),
            picker: RecordingPicker::default(),
            confirmer: RecordingConfirmer::default(),
            confirmations: ConfirmationGate::default(),
        }
    }

    fn authorising(authorise: bool) -> TestDispatcher {
        let dispatcher = dispatcher();
        dispatcher
            .confirmer
            .authorise
            .store(authorise, std::sync::atomic::Ordering::SeqCst);
        dispatcher
    }

    fn prompts(dispatcher: &TestDispatcher) -> usize {
        dispatcher.confirmer.prompts.lock().unwrap().len()
    }

    fn start_params() -> Value {
        json!({
            "target": { "kind": "attach", "url": "http://localhost:5173/" },
            "mode": "deep",
            "probeOrigins": ["http://LOCALHOST:5173/"],
        })
    }

    fn app_url() -> Url {
        Url::parse(if cfg!(windows) {
            "http://tauri.localhost/"
        } else {
            "tauri://localhost/"
        })
        .unwrap()
    }

    async fn call(
        dispatcher: &TestDispatcher,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, EngineCallError> {
        let url = app_url();
        let caller = Caller {
            webview_label: "main",
            window_label: "main",
            url: Some(&url),
        };
        dispatcher.dispatch(caller, method, params).await
    }

    fn forwarded(dispatcher: &TestDispatcher) -> usize {
        dispatcher.forwarder.0.lock().unwrap().len()
    }

    #[tokio::test]
    async fn forwards_an_allowed_renderer_method() {
        let dispatcher = dispatcher();
        assert_eq!(
            call(&dispatcher, "engine.ping", Some(json!({}))).await,
            Ok(json!({ "pong": true }))
        );
        assert_eq!(
            dispatcher.forwarder.0.lock().unwrap().as_slice(),
            &[("engine.ping".to_owned(), Some(json!({})))]
        );
    }

    #[tokio::test]
    async fn a_method_outside_the_allowlist_never_reaches_the_sidecar() {
        let dispatcher = dispatcher();
        for method in ["engine.run", "engine.shutdown", "", "ENGINE.PING"] {
            let error = call(&dispatcher, method, None).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::MethodNotAllowed, "{method}");
        }
        assert_eq!(forwarded(&dispatcher), 0);
    }

    #[test]
    fn the_request_size_counts_the_whole_serialized_request() {
        // Expected lengths are measured on hand-written JSON text, not with `request_size`.
        let cases: [(&str, Option<Value>, &str); 4] = [
            ("engine.ping", None, r#"{"method":"engine.ping"}"#),
            (
                "engine.ping",
                Some(json!({ "message": "hi" })),
                r#"{"method":"engine.ping","params":{"message":"hi"}}"#,
            ),
            (
                "engine.ping",
                Some(json!({ "message": "a\"b\u{e9}\n" })),
                "{\"method\":\"engine.ping\",\"params\":{\"message\":\"a\\\"b\u{e9}\\n\"}}",
            ),
            (
                "m\"x",
                Some(json!([1, null])),
                r#"{"method":"m\"x","params":[1,null]}"#,
            ),
        ];
        for (method, params, text) in cases {
            assert_eq!(request_size(method, params.as_ref()), text.len(), "{text}");
        }
    }

    #[tokio::test]
    async fn a_request_over_1_mib_is_rejected_before_it_is_forwarded() {
        let dispatcher = dispatcher();
        // `{"method":"engine.ping","params":{"blob":"` + blob + `"}}`, measured by hand.
        let wrapper = r#"{"method":"engine.ping","params":{"blob":""}}"#.len();
        assert_eq!(wrapper, 45);
        let at_cap = "x".repeat(MAX_REQUEST_BYTES - wrapper);
        let text = format!(r#"{{"method":"engine.ping","params":{{"blob":"{at_cap}"}}}}"#);
        assert_eq!(text.len(), MAX_REQUEST_BYTES);
        assert!(
            call(&dispatcher, "engine.ping", Some(json!({ "blob": at_cap })))
                .await
                .is_ok(),
            "exactly 1 MiB is accepted"
        );

        let over = format!("{at_cap}x");
        let error = call(&dispatcher, "engine.ping", Some(json!({ "blob": over })))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::RequestTooLarge);
        assert_eq!(forwarded(&dispatcher), 1, "only the request at the cap");

        // Escapes count as they are serialized: 1 MiB of quotes is 2 MiB of JSON.
        let quotes = "\"".repeat(MAX_REQUEST_BYTES / 2);
        let error = call(&dispatcher, "engine.ping", Some(json!({ "blob": quotes })))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::RequestTooLarge);

        let error = call(
            &dispatcher,
            "shell.pickFolder",
            Some(json!({ "title": "x".repeat(MAX_REQUEST_BYTES) })),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::RequestTooLarge);
    }

    #[tokio::test]
    async fn rejects_a_caller_that_is_not_main_or_not_on_the_app_origin() {
        let dispatcher = dispatcher();
        let app = app_url();
        let foreign = Url::parse("https://evil.test/").unwrap();
        for (webview, window, url) in [
            ("other", "main", Some(&app)),
            ("main", "other", Some(&app)),
            ("main", "main", Some(&foreign)),
            ("main", "main", None),
        ] {
            let caller = Caller {
                webview_label: webview,
                window_label: window,
                url,
            };
            let error = dispatcher
                .dispatch(caller, "engine.ping", None)
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::ForbiddenCaller);
        }
        assert_eq!(forwarded(&dispatcher), 0);
    }

    #[tokio::test]
    async fn shell_pick_folder_is_handled_in_rust_with_validated_params() {
        let dispatcher = dispatcher();
        assert_eq!(
            call(
                &dispatcher,
                "shell.pickFolder",
                Some(json!({ "title": "Open project" }))
            )
            .await,
            Ok(json!({ "path": "/projects/shop" }))
        );
        assert_eq!(forwarded(&dispatcher), 0);

        for invalid in [
            Some(json!({ "title": 1 })),
            Some(json!({ "path": "C:\\" })),
            Some(json!({ "title": "a\u{7}" })),
            Some(json!({ "title": null })),
            Some(json!("x")),
            Some(Value::Null),
            None,
        ] {
            let error = call(&dispatcher, "shell.pickFolder", invalid)
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidParams);
        }
        assert_eq!(
            dispatcher.picker.0.lock().unwrap().len(),
            1,
            "the picker never opened for invalid params"
        );
    }

    #[test]
    fn busy_and_timed_out_calls_have_their_own_codes() {
        let busy = EngineCallError::from(CallError::Busy("too many calls"));
        assert_eq!(
            serde_json::to_value(busy).unwrap(),
            json!({ "code": "engine_busy", "message": "too many calls" })
        );
        let timed_out = EngineCallError::from(CallError::TimedOut);
        assert_eq!(timed_out.code, ErrorCode::EngineTimeout);
    }

    #[test]
    fn engine_errors_keep_the_engine_payload() {
        let error = EngineCallError::from(CallError::Engine(RpcError {
            code: -32602,
            message: "invalid params".into(),
            data: None,
        }));
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            json!({
                "code": "engine_error",
                "message": "invalid params",
                "engine": { "code": -32602, "message": "invalid params" }
            })
        );
    }

    #[tokio::test]
    async fn the_renderer_cannot_reach_the_engine_probe_grants() {
        let dispatcher = authorising(true);
        for method in [
            ENGINE_START_WITH_PROBES,
            ENGINE_CONFIRM_QUESTION,
            ENGINE_PENDING_QUESTION,
        ] {
            let error = call(&dispatcher, method, Some(start_params()))
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::MethodNotAllowed, "{method}");
        }
        assert_eq!(forwarded(&dispatcher), 0);
        assert_eq!(prompts(&dispatcher), 0);
        // The same holds for the allowlist generated from the contract.
        let generated = Allowlist::generated();
        assert_eq!(generated.exposure(ENGINE_START_WITH_PROBES), None);
        assert_eq!(generated.exposure(ENGINE_CONFIRM_QUESTION), None);
        assert_eq!(generated.exposure(ENGINE_PENDING_QUESTION), None);
        assert_eq!(
            generated.exposure(START_WITH_PROBES),
            Some(Exposure::ShellLocal)
        );
        assert_eq!(
            generated.exposure(CONFIRM_QUESTION),
            Some(Exposure::ShellLocal)
        );
    }

    #[tokio::test]
    async fn a_cancelled_confirmation_sends_nothing_to_the_engine() {
        let dispatcher = authorising(false);
        assert_eq!(
            call(
                &dispatcher,
                CONFIRM_QUESTION,
                Some(json!({ "runId": "42", "origin": "http://localhost:5173" }))
            )
            .await,
            Ok(json!({ "confirmed": false, "accepted": false }))
        );
        let refused = call(&dispatcher, START_WITH_PROBES, Some(start_params()))
            .await
            .unwrap();
        assert_eq!(refused["ok"], json!(false));
        assert_eq!(refused["code"], json!("not_confirmed"));
        assert_eq!(prompts(&dispatcher), 2);
        // Only the engine's pending question was read; no grant was sent.
        let sent: Vec<String> = dispatcher
            .forwarder
            .0
            .lock()
            .unwrap()
            .iter()
            .map(|(method, _)| method.clone())
            .collect();
        assert_eq!(sent, [ENGINE_PENDING_QUESTION]);
    }

    #[tokio::test]
    async fn no_dialog_opens_when_the_run_no_longer_waits() {
        let dispatcher = authorising(true);
        assert_eq!(
            call(
                &dispatcher,
                CONFIRM_QUESTION,
                Some(json!({ "runId": "gone", "origin": "http://localhost:5173" }))
            )
            .await,
            Ok(json!({ "confirmed": true, "accepted": false }))
        );
        assert_eq!(prompts(&dispatcher), 0);
        assert_eq!(
            forwarded(&dispatcher),
            1,
            "only the pending question was read"
        );
    }

    #[tokio::test]
    async fn an_authorised_question_forwards_exactly_the_confirmed_run_and_origin() {
        let dispatcher = authorising(true);
        assert_eq!(
            call(
                &dispatcher,
                CONFIRM_QUESTION,
                Some(json!({ "runId": "42", "origin": "http://localhost:5173/" }))
            )
            .await,
            Ok(json!({ "confirmed": true, "accepted": true }))
        );
        assert_eq!(
            dispatcher.confirmer.prompts.lock().unwrap().as_slice(),
            &[ProbePrompt {
                origins: vec!["http://localhost:5173".into()],
                run: ProbeRun::Existing("42".into()),
                // The engine's known proxy upstream is shown before the grant.
                upstreams: vec!["https://api.staging.example".into()],
            }]
        );
        let reference = json!({ "runId": "42", "origin": "http://localhost:5173" });
        assert_eq!(
            dispatcher.forwarder.0.lock().unwrap().as_slice(),
            &[
                (ENGINE_PENDING_QUESTION.to_owned(), Some(reference.clone())),
                (ENGINE_CONFIRM_QUESTION.to_owned(), Some(reference)),
            ]
        );
    }

    #[tokio::test]
    async fn an_authorised_start_forwards_the_canonical_origins() {
        let dispatcher = authorising(true);
        assert_eq!(
            call(&dispatcher, START_WITH_PROBES, Some(start_params())).await,
            Ok(json!({ "ok": true, "runId": "9" }))
        );
        let forwarded = dispatcher.forwarder.0.lock().unwrap();
        assert_eq!(forwarded.len(), 1);
        assert_eq!(forwarded[0].0, ENGINE_START_WITH_PROBES);
        assert_eq!(
            forwarded[0].1.as_ref().unwrap()["probeOrigins"],
            json!(["http://localhost:5173"])
        );
        let prompts = dispatcher.confirmer.prompts.lock().unwrap();
        assert_eq!(prompts[0].origins, ["http://localhost:5173"]);
        assert_eq!(
            prompts[0].run,
            ProbeRun::New("http://localhost:5173/".into())
        );
    }

    #[tokio::test]
    async fn invalid_confirmation_params_never_open_the_dialog() {
        let dispatcher = authorising(true);
        for (method, params) in [
            (
                CONFIRM_QUESTION,
                Some(json!({ "runId": "42", "origin": "http://10.0.0.7:3000" })),
            ),
            (
                CONFIRM_QUESTION,
                Some(json!({ "runId": "42", "origin": "http://localhost", "authorise": true })),
            ),
            (CONFIRM_QUESTION, None),
            (
                START_WITH_PROBES,
                Some(json!({
                    "target": { "kind": "attach", "url": "http://localhost:5173/" },
                    "mode": "standard",
                    "probeOrigins": ["http://localhost:5173"],
                })),
            ),
            (
                START_WITH_PROBES,
                Some(json!({
                    "target": { "kind": "attach", "url": "http://localhost:5173/" },
                    "mode": "deep",
                    "probeOrigins": ["https://example.test"],
                })),
            ),
            (START_WITH_PROBES, Some(json!("deep"))),
        ] {
            let error = call(&dispatcher, method, params).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidParams, "{method}");
        }
        assert_eq!(prompts(&dispatcher), 0);
        assert_eq!(forwarded(&dispatcher), 0);
    }

    #[tokio::test]
    async fn a_confirmation_is_refused_while_another_is_open() {
        let dispatcher = authorising(true);
        let open = dispatcher.confirmations.try_open().unwrap();
        let error = call(&dispatcher, START_WITH_PROBES, Some(start_params()))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::ShellError);
        assert_eq!(prompts(&dispatcher), 0);
        drop(open);
        assert!(
            call(&dispatcher, START_WITH_PROBES, Some(start_params()))
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn a_foreign_caller_never_opens_the_dialog() {
        let dispatcher = authorising(true);
        let app = app_url();
        let foreign = Url::parse("https://evil.test/").unwrap();
        for (webview, url) in [
            ("other", Some(&app)),
            ("main", Some(&foreign)),
            ("main", None),
        ] {
            let caller = Caller {
                webview_label: webview,
                window_label: "main",
                url,
            };
            let error = dispatcher
                .dispatch(caller, START_WITH_PROBES, Some(start_params()))
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::ForbiddenCaller);
        }
        assert_eq!(prompts(&dispatcher), 0);
        assert_eq!(forwarded(&dispatcher), 0);
    }
}
