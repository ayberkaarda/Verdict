//! Native confirmation of probe grants (SPEC §4.3, §4.6).
//!
//! The renderer can decline probes through an ordinary engine method, but it can never grant
//! them: the engine methods that grant (`engine.run.startWithProbes`,
//! `engine.run.probeAuthorisation.confirm`) are `internal` and so never in the allowlist. The
//! renderer asks the shell instead (`shell.run.startWithProbes`, `shell.probeAuthorisation.confirm`),
//! the shell shows a native dialog naming the exact origins and run, and only an explicit
//! "Authorise" there makes the shell send the grant. The dialog text is built here from validated
//! params and fixed facts, never from renderer-supplied prose.

use std::fmt::Write as _;
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Map, Value};
use tauri::Url;

use crate::engine_call::EngineCallError;

/// Shell-local: confirm an in-run probe question, then authorise it.
pub const CONFIRM_QUESTION: &str = "shell.probeAuthorisation.confirm";
/// Shell-local: confirm the probe origins of a new run, then start it.
pub const START_WITH_PROBES: &str = "shell.run.startWithProbes";
/// Engine-only: authorise a pending probe question (sent after confirmation).
pub const ENGINE_CONFIRM_QUESTION: &str = "engine.run.probeAuthorisation.confirm";
/// Engine-only: the pending probe question, read before the dialog to show the engine's facts.
pub const ENGINE_PENDING_QUESTION: &str = "engine.run.probeAuthorisation.pending";
/// Engine-only: start a run with probe origins (sent after confirmation).
pub const ENGINE_START_WITH_PROBES: &str = "engine.run.startWithProbes";

/// Failed logins of the synthetic user the rate-limit probe may send (`PROBE_LOGIN_ATTEMPTS`).
const LOGIN_ATTEMPTS: u32 = 20;
/// Requests all probes of a run share (`PROBE_MAX_REQUESTS`).
const MAX_REQUESTS: u32 = 150;
/// Probe origins one run may be given (the contract's `max(8)`).
pub const MAX_PROBE_ORIGINS: usize = 8;
/// Longest accepted run id, in UTF-16 code units (the contract's `max(200)`).
const MAX_RUN_ID: usize = 200;
/// Longest accepted origin or target text (the contract's `max(2048)` / `max(4096)`).
const MAX_ORIGIN: usize = 2048;
const MAX_PROJECT_PATH: usize = 4096;

/// The dialog's title and buttons.
pub const TITLE: &str = "Authorise security probes";
pub const AUTHORISE: &str = "Authorise";
pub const CANCEL: &str = "Cancel";

/// The canonical form (`new URL(value).origin`) of a loopback http(s) origin: scheme, host and
/// port only, the host `localhost`, a `*.localhost` name, 127.0.0.0/8 or `[::1]`. The engine
/// checks the same again; the shell needs it to show exactly what it will send.
///
/// # Errors
///
/// Returns a message for anything else (credentials, a path, query or fragment, another host).
pub fn canonical_probe_origin(value: &str) -> Result<String, String> {
    if value.is_empty() || value.len() > MAX_ORIGIN {
        return Err("a probe origin is 1 to 2048 characters".into());
    }
    if value
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err("a probe origin has no spaces, control characters or backslashes".into());
    }
    let url = Url::parse(value).map_err(|_| "a probe origin must be a valid URL".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("a probe origin is http or https".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("a probe origin is a scheme, host and port only".into());
    }
    // The URL parser already normalised the host: IPv4 in dotted form, IPv6 in brackets, names
    // lower-case and in ASCII. As in the engine, one trailing dot is ignored for eligibility and
    // kept in the canonical origin (the shared cases in packages/shared/test/fixtures).
    let host = url.host_str().unwrap_or_default();
    let bare = host.strip_suffix('.').unwrap_or(host);
    let loopback = if let Some(v6) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        v6.parse::<Ipv6Addr>() == Ok(Ipv6Addr::LOCALHOST)
    } else if let Ok(v4) = bare.parse::<Ipv4Addr>() {
        v4.octets()[0] == 127
    } else {
        bare == "localhost" || bare.ends_with(".localhost")
    };
    if !loopback {
        return Err("security probes run only against loopback origins".into());
    }
    Ok(url.origin().ascii_serialization())
}

/// Which run a confirmation is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeRun {
    /// A run that is asking now.
    Existing(String),
    /// A new Deep run of this target, shown in full (see [`StartWithProbesParams::parse`]).
    New(String),
}

/// What the native dialog shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbePrompt {
    /// Canonical loopback origins the grant covers.
    pub origins: Vec<String>,
    pub run: ProbeRun,
    /// Known non-loopback destinations the origin forwards requests to, as the engine reported
    /// them for the pending question; probes sent to the origin can reach them.
    pub upstreams: Vec<String>,
}

impl ProbePrompt {
    /// The dialog text: the exact origins, the run, known proxy upstreams and what the probes do.
    #[must_use]
    pub fn message(&self) -> String {
        let mut text = String::from("Authorise active security probes against:\n");
        for origin in &self.origins {
            let _ = writeln!(text, "    {origin}");
        }
        if !self.upstreams.is_empty() {
            text.push_str(
                "\nThis service forwards requests to these other hosts, which the probes can reach \
                 through it:\n",
            );
            for upstream in &self.upstreams {
                let _ = writeln!(text, "    {upstream}");
            }
        }
        match &self.run {
            ProbeRun::Existing(run_id) => {
                let _ = writeln!(text, "\nRun: {run_id} (running now)");
            }
            ProbeRun::New(target) => {
                let _ = writeln!(text, "\nRun: a new Deep run of {target}");
            }
        }
        let _ = write!(
            text,
            "\nFor this run only, the probes send:\n\
             - GET and HEAD requests, and POST only to the app's own login and logout forms\n\
             - up to {LOGIN_ATTEMPTS} failed logins of a synthetic @example.invalid user\n\
             - at most {MAX_REQUESTS} requests in all\n\
             After the app tests finish, probes may also log the configured test account in and \
             out.\n\
             \nNothing is stored; the next run asks again."
        );
        text
    }
}

/// The engine's pending probe question, as `engine.run.probeAuthorisation.pending` returns it.
///
/// # Errors
///
/// Returns a message when the reply is not `{ request: null | { origin, upstreams? } }`, names
/// another origin, or carries an upstream the dialog cannot show safely.
pub fn pending_upstreams(reply: &Value, origin: &str) -> Result<Option<Vec<String>>, String> {
    let request = match reply.get("request") {
        Some(Value::Null) => return Ok(None),
        Some(Value::Object(request)) => request,
        _ => return Err("the engine sent no pending question".into()),
    };
    if request.get("origin").and_then(Value::as_str) != Some(origin) {
        return Err("the engine's pending question names another origin".into());
    }
    let upstreams = match request.get("upstreams") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(entries)) if entries.len() <= MAX_PROBE_ORIGINS => entries
            .iter()
            .map(|entry| match entry {
                Value::String(upstream)
                    if !upstream.is_empty()
                        && upstream.len() <= MAX_ORIGIN
                        && !upstream
                            .chars()
                            .any(|c| c.is_control() || is_bidi_control(c)) =>
                {
                    Ok(upstream.clone())
                }
                _ => Err("the engine sent an upstream the dialog cannot show".to_owned()),
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err("the engine sent an invalid upstream list".into()),
    };
    Ok(Some(upstreams))
}

/// Shows the native confirmation. Resolves `true` only for an explicit "Authorise".
pub trait ProbeConfirmer: Send + Sync {
    fn confirm(
        &self,
        prompt: ProbePrompt,
    ) -> impl Future<Output = Result<bool, EngineCallError>> + Send;
}

/// One native confirmation at a time: a renderer cannot stack dialogs.
#[derive(Debug, Default)]
pub struct ConfirmationGate(AtomicBool);

/// Holds the gate until dropped.
#[derive(Debug)]
pub struct ConfirmationTicket<'a>(&'a AtomicBool);

impl ConfirmationGate {
    /// The ticket, or `None` while another confirmation is open.
    #[must_use]
    pub fn try_open(&self) -> Option<ConfirmationTicket<'_>> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| ConfirmationTicket(&self.0))
    }
}

impl Drop for ConfirmationTicket<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Validated params of `shell.probeAuthorisation.confirm`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmQuestionParams {
    pub run_id: String,
    /// Canonical loopback origin.
    pub origin: String,
}

impl ConfirmQuestionParams {
    /// Parses `{ runId, origin }` (no other key).
    ///
    /// # Errors
    ///
    /// Returns a message for a non-object, unknown fields, a bad run id or a non-loopback origin.
    pub fn parse(params: Option<&Value>) -> Result<Self, String> {
        let object = object(params)?;
        only_keys(object, &["runId", "origin"])?;
        let run_id = match object.get("runId") {
            Some(Value::String(id)) => id,
            _ => return Err("runId must be a string".into()),
        };
        let units = run_id.encode_utf16().count();
        if units == 0 || units > MAX_RUN_ID || !run_id.chars().all(|c| c.is_ascii_graphic()) {
            return Err("runId must be 1 to 200 visible ASCII characters".into());
        }
        let origin = match object.get("origin") {
            Some(Value::String(origin)) => canonical_probe_origin(origin)?,
            _ => return Err("origin must be a string".into()),
        };
        Ok(Self {
            run_id: run_id.clone(),
            origin,
        })
    }

    /// The dialog for this question, with the upstreams the engine reported for it.
    #[must_use]
    pub fn prompt(&self, upstreams: Vec<String>) -> ProbePrompt {
        ProbePrompt {
            origins: vec![self.origin.clone()],
            run: ProbeRun::Existing(self.run_id.clone()),
            upstreams,
        }
    }

    /// The engine call sent after confirmation.
    #[must_use]
    pub fn engine_params(&self) -> Value {
        serde_json::json!({ "runId": self.run_id, "origin": self.origin })
    }
}

/// Validated params of `shell.run.startWithProbes`.
#[derive(Debug, Clone, PartialEq)]
pub struct StartWithProbesParams {
    /// Canonical loopback origins, each once, in the order given.
    pub origins: Vec<String>,
    /// The target as shown in the dialog.
    pub target: String,
    /// The params sent to `engine.run.startWithProbes`: the renderer's, with the canonical origins.
    pub engine_params: Value,
}

impl StartWithProbesParams {
    /// Parses the start params. The shell checks what it shows (the probe origins and the target)
    /// and that the run is Deep; the engine validates the rest with the shared contract.
    ///
    /// # Errors
    ///
    /// Returns a message for a non-object, unknown fields, a mode other than `deep`, a missing,
    /// empty, over-long or non-loopback origin list, or a target it cannot show.
    pub fn parse(params: Option<&Value>) -> Result<Self, String> {
        let object = object(params)?;
        only_keys(
            object,
            &[
                "target",
                "mode",
                "confirmNonLoopback",
                "probeDeclined",
                "probeOrigins",
            ],
        )?;
        if object.get("mode") != Some(&Value::String("deep".into())) {
            return Err("probes run only in a Deep run (mode must be \"deep\")".into());
        }
        let Some(Value::Array(entries)) = object.get("probeOrigins") else {
            return Err("probeOrigins must be an array".into());
        };
        if entries.is_empty() || entries.len() > MAX_PROBE_ORIGINS {
            return Err(format!(
                "probeOrigins takes 1 to {MAX_PROBE_ORIGINS} origins"
            ));
        }
        let mut origins: Vec<String> = Vec::with_capacity(entries.len());
        for entry in entries {
            let Value::String(entry) = entry else {
                return Err("probeOrigins must be strings".into());
            };
            let origin = canonical_probe_origin(entry)?;
            if !origins.contains(&origin) {
                origins.push(origin);
            }
        }
        let target = shown_target(object.get("target"))?;
        let mut forwarded = object.clone();
        forwarded.insert(
            "probeOrigins".into(),
            Value::Array(origins.iter().cloned().map(Value::String).collect()),
        );
        Ok(Self {
            origins,
            target,
            engine_params: Value::Object(forwarded),
        })
    }

    /// The dialog for this start.
    #[must_use]
    pub fn prompt(&self) -> ProbePrompt {
        ProbePrompt {
            origins: self.origins.clone(),
            run: ProbeRun::New(self.target.clone()),
            upstreams: Vec::new(),
        }
    }
}

fn object(params: Option<&Value>) -> Result<&Map<String, Value>, String> {
    match params {
        Some(Value::Object(object)) => Ok(object),
        _ => Err("params must be an object".into()),
    }
}

fn only_keys(object: &Map<String, Value>, known: &[&str]) -> Result<(), String> {
    match object.keys().find(|key| !known.contains(&key.as_str())) {
        Some(unknown) => {
            let unknown: String = unknown.chars().take(64).collect();
            Err(format!("unknown field {unknown:?}"))
        }
        None => Ok(()),
    }
}

/// The run target as the dialog shows it, in full: an attach URL's origin and path (an attach URL
/// with credentials is refused; query and fragment are left out) with its project folder when one
/// is given, or the managed project folder.
fn shown_target(target: Option<&Value>) -> Result<String, String> {
    let Some(Value::Object(target)) = target else {
        return Err("target must be an object".into());
    };
    let text = |key: &str, max: usize| match target.get(key) {
        Some(Value::String(value))
            if !value.is_empty()
                && value.len() <= max
                && !value.chars().any(|c| c.is_control() || is_bidi_control(c)) =>
        {
            Ok(value.as_str())
        }
        _ => Err(format!("target.{key} is not a valid value")),
    };
    let shown = match target.get("kind") {
        Some(Value::String(kind)) if kind == "attach" => {
            let url = Url::parse(text("url", MAX_ORIGIN)?)
                .map_err(|_| "target.url is not a valid URL".to_owned())?;
            if !url.username().is_empty() || url.password().is_some() {
                return Err("target.url must not contain credentials".into());
            }
            let shown = format!("{}{}", url.origin().ascii_serialization(), url.path());
            match target.get("projectPath") {
                None => shown,
                Some(_) => format!(
                    "{shown} with the project folder {}",
                    text("projectPath", MAX_PROJECT_PATH)?
                ),
            }
        }
        Some(Value::String(kind)) if kind == "managed" => {
            text("projectPath", MAX_PROJECT_PATH)?.to_owned()
        }
        _ => return Err("target.kind must be \"attach\" or \"managed\"".into()),
    };
    Ok(shown)
}

/// Characters that reorder displayed text (a spoofing risk in a dialog).
fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonicalises_loopback_origins_like_the_engine() {
        for (input, expected) in [
            ("http://127.0.0.1:3000", "http://127.0.0.1:3000"),
            ("http://127.0.0.1:3000/", "http://127.0.0.1:3000"),
            ("HTTP://LOCALHOST:3000", "http://localhost:3000"),
            ("http://localhost:80", "http://localhost"),
            ("https://localhost:443/", "https://localhost"),
            ("http://[0:0:0:0:0:0:0:1]:8080", "http://[::1]:8080"),
            ("http://127.1:5000", "http://127.0.0.1:5000"),
            ("http://App.localhost:3000/", "http://app.localhost:3000"),
        ] {
            assert_eq!(
                canonical_probe_origin(input).as_deref(),
                Ok(expected),
                "{input}"
            );
        }
    }

    #[test]
    fn refuses_anything_but_a_plain_loopback_origin() {
        for input in [
            "",
            "http://10.0.0.7:3000",
            "http://example.test",
            "http://0.0.0.0:3000",
            "http://[::]:3000",
            "http://user:pw@127.0.0.1:3000",
            "http://127.0.0.1:3000/admin",
            "http://127.0.0.1:3000?x=1",
            "http://127.0.0.1:3000#top",
            "http://127.0.0.1:3000\\@evil.test",
            "ftp://127.0.0.1",
            "file:///etc/passwd",
            " http://127.0.0.1:3000",
            "127.0.0.1:3000",
            "http://localhost.evil.test",
        ] {
            assert!(
                canonical_probe_origin(input).is_err(),
                "{input} was accepted"
            );
        }
    }

    #[test]
    fn parses_a_question_confirmation() {
        let params = ConfirmQuestionParams::parse(Some(
            &json!({ "runId": "42", "origin": "http://localhost:5173/" }),
        ))
        .unwrap();
        assert_eq!(params.origin, "http://localhost:5173");
        assert_eq!(
            params.engine_params(),
            json!({ "runId": "42", "origin": "http://localhost:5173" })
        );
        for invalid in [
            json!({ "runId": "42", "origin": "http://localhost:5173", "authorise": true }),
            json!({ "runId": "", "origin": "http://localhost:5173" }),
            json!({ "runId": "4 2", "origin": "http://localhost:5173" }),
            json!({ "runId": "r\u{202E}1", "origin": "http://localhost:5173" }),
            json!({ "runId": "x".repeat(201), "origin": "http://localhost:5173" }),
            json!({ "runId": 42, "origin": "http://localhost:5173" }),
            json!({ "runId": "42", "origin": "http://10.0.0.7" }),
            json!({ "runId": "42" }),
            json!("42"),
            Value::Null,
        ] {
            assert!(
                ConfirmQuestionParams::parse(Some(&invalid)).is_err(),
                "{invalid}"
            );
        }
        assert!(ConfirmQuestionParams::parse(None).is_err());
    }

    #[test]
    fn parses_a_start_and_forwards_exactly_the_shown_origins() {
        let params = StartWithProbesParams::parse(Some(&json!({
            "target": { "kind": "attach", "url": "http://localhost:5173/app?token=x#y" },
            "mode": "deep",
            "probeDeclined": ["http://localhost:4000"],
            "probeOrigins": ["http://LOCALHOST:5173/", "http://localhost:5173"],
        })))
        .unwrap();
        assert_eq!(params.origins, ["http://localhost:5173"]);
        assert_eq!(params.target, "http://localhost:5173/app");
        assert_eq!(
            params.engine_params,
            json!({
                "target": { "kind": "attach", "url": "http://localhost:5173/app?token=x#y" },
                "mode": "deep",
                "probeDeclined": ["http://localhost:4000"],
                "probeOrigins": ["http://localhost:5173"],
            })
        );
        let message = params.prompt().message();
        assert!(message.contains("    http://localhost:5173\n"));
        assert!(message.contains("a new Deep run of http://localhost:5173/app"));
        assert!(!message.contains("token"));
        assert!(!message.contains("pw"));
    }

    #[test]
    fn refuses_a_start_it_cannot_show_or_that_is_not_deep() {
        let attach = json!({ "kind": "attach", "url": "http://localhost:5173" });
        let origin = json!(["http://localhost:5173"]);
        for invalid in [
            json!({ "target": attach, "mode": "standard", "probeOrigins": origin }),
            json!({ "target": attach, "probeOrigins": origin }),
            json!({ "target": attach, "mode": "deep" }),
            json!({ "target": attach, "mode": "deep", "probeOrigins": [] }),
            json!({ "target": attach, "mode": "deep", "probeOrigins": vec!["http://localhost:1"; 9] }),
            json!({ "target": attach, "mode": "deep", "probeOrigins": ["http://10.0.0.7"] }),
            json!({ "target": attach, "mode": "deep", "probeOrigins": [1] }),
            json!({ "target": attach, "mode": "deep", "probeOrigins": origin, "trustWorkspace": true }),
            json!({ "target": { "kind": "attach", "url": "not a url" }, "mode": "deep", "probeOrigins": origin }),
            json!({ "target": { "kind": "managed", "projectPath": "C:\\x\u{202E}y" }, "mode": "deep", "probeOrigins": origin }),
            json!({ "target": { "kind": "other" }, "mode": "deep", "probeOrigins": origin }),
            json!({ "mode": "deep", "probeOrigins": origin }),
            json!([]),
        ] {
            assert!(
                StartWithProbesParams::parse(Some(&invalid)).is_err(),
                "{invalid}"
            );
        }
        assert!(StartWithProbesParams::parse(None).is_err());
    }

    #[test]
    fn the_message_names_the_run_and_the_disclosure() {
        let message = ProbePrompt {
            origins: vec!["http://localhost:5173".into()],
            run: ProbeRun::Existing("42".into()),
            upstreams: Vec::new(),
        }
        .message();
        assert!(!message.contains("forwards requests"));
        for expected in [
            "    http://localhost:5173\n",
            "Run: 42 (running now)",
            "GET and HEAD requests, and POST only to the app's own login and logout forms",
            "up to 20 failed logins of a synthetic @example.invalid user",
            "at most 150 requests in all",
            "For this run only",
            "probes may also log the configured test account in and out",
        ] {
            assert!(
                message.contains(expected),
                "{expected} missing from {message}"
            );
        }
    }

    #[test]
    fn the_message_names_known_proxy_upstreams() {
        let message = ProbePrompt {
            origins: vec!["http://localhost:5173".into()],
            run: ProbeRun::Existing("42".into()),
            upstreams: vec!["https://api.staging.example".into()],
        }
        .message();
        assert!(message.contains("forwards requests to these other hosts"));
        assert!(message.contains(
            "    https://api.staging.example
"
        ));
    }

    #[test]
    fn reads_the_engine_pending_question() {
        let origin = "http://localhost:5173";
        assert_eq!(
            pending_upstreams(&json!({ "request": null }), origin),
            Ok(None)
        );
        assert_eq!(
            pending_upstreams(
                &json!({ "request": { "origin": origin, "kind": "reused" } }),
                origin
            ),
            Ok(Some(Vec::new()))
        );
        assert_eq!(
            pending_upstreams(
                &json!({ "request": { "origin": origin, "upstreams": ["https://api.example"] } }),
                origin
            ),
            Ok(Some(vec!["https://api.example".to_owned()]))
        );
        for invalid in [
            json!({}),
            json!({ "request": { "origin": "http://localhost:1" } }),
            json!({ "request": { "origin": origin, "upstreams": "https://api.example" } }),
            json!({ "request": { "origin": origin, "upstreams": ["a\u{202E}b"] } }),
            json!({ "request": { "origin": origin, "upstreams": [""] } }),
            json!({ "request": { "origin": origin, "upstreams": vec!["https://a.example"; 9] } }),
        ] {
            assert!(pending_upstreams(&invalid, origin).is_err(), "{invalid}");
        }
    }

    #[test]
    fn shows_the_full_target_and_refuses_attach_credentials() {
        let origins = json!(["http://localhost:5173"]);
        let long = format!("C:\\{}", "a".repeat(400));
        let managed = StartWithProbesParams::parse(Some(&json!({
            "target": { "kind": "managed", "projectPath": long },
            "mode": "deep",
            "probeOrigins": origins,
        })))
        .unwrap();
        assert_eq!(managed.target, long, "never shortened");
        let attach = StartWithProbesParams::parse(Some(&json!({
            "target": { "kind": "attach", "url": "http://localhost:5173/app", "projectPath": "D:\\work\\shop" },
            "mode": "deep",
            "probeOrigins": origins,
        })))
        .unwrap();
        assert_eq!(
            attach.target,
            "http://localhost:5173/app with the project folder D:\\work\\shop"
        );
        for url in [
            "http://user:pw@localhost:5173/",
            "http://user@localhost:5173/",
        ] {
            assert!(
                StartWithProbesParams::parse(Some(&json!({
                    "target": { "kind": "attach", "url": url },
                    "mode": "deep",
                    "probeOrigins": origins,
                })))
                .is_err(),
                "{url}"
            );
        }
    }

    const SHARED_CASES: &str =
        include_str!("../../../../packages/shared/test/fixtures/probe-origin-cases.json");

    #[test]
    fn reads_the_shared_probe_origin_cases_like_the_engine() {
        let cases: Value = serde_json::from_str(SHARED_CASES).unwrap();
        let cases = cases["cases"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let input = case["input"].as_str().unwrap();
            let expected = case["canonical"].as_str();
            assert_eq!(
                canonical_probe_origin(input).ok().as_deref(),
                expected,
                "{input}"
            );
        }
    }

    #[test]
    fn opens_one_confirmation_at_a_time() {
        let gate = ConfirmationGate::default();
        let first = gate.try_open().expect("the first opens");
        assert!(gate.try_open().is_none(), "a second waits for the first");
        drop(first);
        assert!(gate.try_open().is_some(), "the gate reopens");
    }
}
