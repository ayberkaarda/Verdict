//! Verdict desktop shell: the renderer's only door to the engine.
//!
//! The renderer can call exactly one command, `engine_call`, and listen to `engine://event` and
//! `engine://status`. The shell checks the caller, the method allowlist and the request size,
//! builds the JSON-RPC envelope, and supervises the engine sidecar.

pub mod allowlist;
pub mod caller;
#[cfg(feature = "e2e")]
pub mod e2e_hooks;
pub mod engine_call;
pub mod ndjson;
pub mod probe_confirm;
pub mod process;
pub mod redact;
pub mod rpc;
pub mod shell_local;
pub mod supervisor;

#[cfg(test)]
mod test_support;

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::oneshot;

use crate::allowlist::Allowlist;
use crate::caller::{AllowedOrigins, MAIN_LABEL};
use crate::engine_call::{Caller, Dispatcher, EngineCallError, ErrorCode, FolderPicker};
use crate::probe_confirm::{
    AUTHORISE, CANCEL, ConfirmationGate, ProbeConfirmer, ProbePrompt, TITLE,
};
use crate::rpc::Notification;
use crate::shell_local::{PickFolderParams, ShareFolderMemory};
use crate::supervisor::{
    EngineStatus, SidecarPaths, Supervisor, SupervisorConfig, SupervisorEvents,
};

/// Engine notifications, forwarded unchanged as `{ method, params }`.
pub const ENGINE_EVENT: &str = "engine://event";
/// Sidecar lifecycle changes.
pub const ENGINE_STATUS: &str = "engine://status";

/// Extra Chromium arguments WebView2 reads from the environment. A debugging port in it would
/// expose the privileged `main` renderer, so the shell never lets it through.
pub const WEBVIEW2_ARGUMENTS_VAR: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

/// Environment variables that open a debugging channel into WebView2; removed at start-up.
pub const WEBVIEW2_DEBUGGING_VARS: [&str; 2] =
    [WEBVIEW2_ARGUMENTS_VAR, "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER"];

const WEBKIT_INSPECTOR_VARS: [&str; 2] = [WEBKIT_AUTOMATION_VAR, "WEBKIT_INSPECTOR_HTTP_SERVER"];

/// WebKitWebDriver (behind tauri-driver) hands the app it launches its automation channel
/// through this variable: the Linux E2E build is driven over it, so only that build keeps it.
const WEBKIT_AUTOMATION_VAR: &str = "WEBKIT_INSPECTOR_SERVER";

/// The inspector variables `sanitize_environment` removes. A release build (`e2e` off) removes
/// all of them; the E2E build keeps only WebKitWebDriver's automation channel.
fn removed_inspector_variables(e2e: bool) -> impl Iterator<Item = &'static str> {
    WEBVIEW2_DEBUGGING_VARS
        .into_iter()
        .chain(WEBKIT_INSPECTOR_VARS)
        .filter(move |name| !(e2e && *name == WEBKIT_AUTOMATION_VAR))
}

/// Allows the packaging check's Windows E2E build to exercise WebView2's inherited arguments.
#[cfg(all(windows, feature = "e2e"))]
const E2E_UNSANITIZED_WEBVIEW2_VAR: &str = "VERDICT_E2E_UNSANITIZED_WEBVIEW2";

/// E2E build only: the WebView2 remote-debugging port.
pub const E2E_CDP_PORT_VAR: &str = "VERDICT_E2E_CDP_PORT";
/// E2E build only: overrides the app data directory handed to the engine.
pub const E2E_DATA_DIR_VAR: &str = "VERDICT_E2E_DATA_DIR";
/// The shell's own state in the app data directory: the remembered report share folder.
pub const SHELL_STATE_FILE: &str = "shell-state.json";

/// E2E build only: the WebView2 profile directory (a fresh one per test run).
pub const E2E_WEBVIEW_DATA_DIR_VAR: &str = "VERDICT_E2E_WEBVIEW_DATA_DIR";

/// The browser arguments wry passes to WebView2 by default. A window that sets its own
/// arguments replaces these, so it has to repeat them.
const WRY_DEFAULT_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// Removes inherited WebView and engine inspector settings before either process starts.
///
/// E2E normally passes its debugging port to the window builder. WebView2 ignores environment
/// overrides on elevated hosts, including hosted CI runners. The packaging control explicitly
/// opts into inherited WebView2 arguments to verify that startup sanitization blocks them.
///
/// # Safety
///
/// Must be called at the start of `main`, before any other thread exists (it changes the
/// process environment).
pub unsafe fn sanitize_environment() {
    // SAFETY: the caller guarantees the process is still single-threaded.
    unsafe { supervisor::sanitize_engine_environment() };

    #[cfg(all(windows, feature = "e2e"))]
    if std::env::var_os(E2E_UNSANITIZED_WEBVIEW2_VAR).is_some_and(|value| value == "1") {
        return;
    }

    for name in removed_inspector_variables(cfg!(feature = "e2e")) {
        // SAFETY: the caller guarantees the process is still single-threaded.
        unsafe { std::env::remove_var(name) };
    }
}

/// The WebView2 browser arguments of the E2E build for a requested debugging port: wry's
/// defaults plus the port, or `None` unless the request is a valid, non-zero port number.
fn e2e_webview_arguments(port: Option<std::ffi::OsString>) -> Option<String> {
    let port: u16 = port?.to_str()?.parse().ok()?;
    (port != 0).then(|| format!("{WRY_DEFAULT_BROWSER_ARGS} --remote-debugging-port={port}"))
}

/// The extra browser arguments the main window is created with. A release build (`e2e` off)
/// never sets any, whatever the environment requests, so it passes no debugging flag; only the
/// E2E build turns a valid `VERDICT_E2E_CDP_PORT` into a remote-debugging port.
fn main_window_browser_arguments(e2e: bool, port: Option<std::ffi::OsString>) -> Option<String> {
    if !e2e {
        return None;
    }
    e2e_webview_arguments(port)
}

/// The answer to every permission request from the webview (camera, microphone, geolocation,
/// notifications and anything else): denied (SPEC §4.3).
#[must_use]
pub fn permission_response(kind: &PermissionKind) -> PermissionResponse {
    eprintln!("[verdict-shell] denied a webview permission request ({kind:?})");
    PermissionResponse::Deny
}

type ShellDispatcher = Dispatcher<Arc<Supervisor>, DialogPicker, DialogConfirmer>;

/// The renderer's only command.
#[tauri::command]
async fn engine_call(
    webview: tauri::Webview,
    dispatcher: tauri::State<'_, ShellDispatcher>,
    method: String,
    params: Option<Value>,
) -> Result<Value, EngineCallError> {
    let url = webview.url().ok();
    let window = webview.window();
    let caller = Caller {
        webview_label: webview.label(),
        window_label: window.label(),
        url: url.as_ref(),
    };
    dispatcher.dispatch(caller, &method, params).await
}

/// Sends supervisor events to the `main` webview only.
struct TauriEvents(AppHandle);

impl SupervisorEvents for TauriEvents {
    fn status(&self, status: &EngineStatus) {
        let _ = self.0.emit_to(MAIN_LABEL, ENGINE_STATUS, status);
    }

    fn notification(&self, notification: &Notification) {
        let _ = self.0.emit_to(MAIN_LABEL, ENGINE_EVENT, notification);
    }
}

/// `shell.pickFolder` through the dialog plugin, on the Rust side only.
struct DialogPicker(AppHandle);

impl FolderPicker for DialogPicker {
    async fn pick_folder(
        &self,
        params: PickFolderParams,
    ) -> Result<Option<String>, EngineCallError> {
        // The E2E window is never shown: a preset file answers instead of the native picker.
        #[cfg(feature = "e2e")]
        if let Some(answer) = e2e_hooks::preset_folder() {
            return answer.map_err(|message| EngineCallError::new(ErrorCode::ShellError, message));
        }
        let (sender, receiver) = oneshot::channel();
        let mut dialog = self.0.dialog().file();
        if let Some(title) = params.title {
            dialog = dialog.set_title(title);
        }
        if let Some(window) = self.0.get_webview_window(MAIN_LABEL) {
            dialog = dialog.set_parent(&window);
        }
        dialog.pick_folder(move |path| {
            let _ = sender.send(path);
        });
        let shell_error = |message: &str| EngineCallError::new(ErrorCode::ShellError, message);
        let Some(path) = receiver
            .await
            .map_err(|_| shell_error("the folder picker closed unexpectedly"))?
        else {
            return Ok(None);
        };
        let path = path
            .into_path()
            .map_err(|_| shell_error("the folder picker returned no local path"))?;
        path.into_os_string()
            .into_string()
            .map(Some)
            .map_err(|_| shell_error("the chosen path is not valid Unicode"))
    }
}

/// The native probe confirmation (SPEC §4.3): a modal message dialog owned by the main window,
/// drawn by the OS outside the webview, so the renderer can neither click nor alter it. Only its
/// "Authorise" button confirms; Cancel, Escape or closing it does not.
struct DialogConfirmer(AppHandle);

impl ProbeConfirmer for DialogConfirmer {
    async fn confirm(&self, prompt: ProbePrompt) -> Result<bool, EngineCallError> {
        let (sender, receiver) = oneshot::channel();
        let mut dialog = self
            .0
            .dialog()
            .message(prompt.message())
            .title(TITLE)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                AUTHORISE.to_owned(),
                CANCEL.to_owned(),
            ));
        if let Some(window) = self.0.get_webview_window(MAIN_LABEL) {
            dialog = dialog.parent(&window);
        }
        dialog.show(move |authorised| {
            let _ = sender.send(authorised);
        });
        receiver.await.map_err(|_| {
            EngineCallError::new(
                ErrorCode::ShellError,
                "the probe confirmation closed unexpectedly",
            )
        })
    }
}

fn allowed_origins(app: &AppHandle) -> AllowedOrigins {
    match &app.config().build.dev_url {
        Some(dev_url) if tauri::is_dev() => AllowedOrigins::dev_server(dev_url),
        _ => AllowedOrigins::production(),
    }
}

/// The app data directory handed to the engine, created if needed.
fn data_dir(app: &AppHandle) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let mut dir = app.path().app_data_dir()?;
    if cfg!(feature = "e2e")
        && let Some(e2e) = std::env::var_os(E2E_DATA_DIR_VAR)
    {
        dir = PathBuf::from(e2e);
    }
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn sidecar_paths(app: &AppHandle) -> Result<SidecarPaths, Box<dyn std::error::Error>> {
    let exe = std::env::current_exe()?;
    let exe_dir = exe
        .parent()
        .ok_or("the app executable has no directory")?
        .to_path_buf();
    Ok(SidecarPaths {
        exe_dir,
        resource_dir: app.path().resource_dir()?,
        data_dir: data_dir(app)?,
    })
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let origins = allowed_origins(&handle);

    // A release build without its bundled Node and engine does not start.
    let paths = sidecar_paths(&handle)?;
    let share = ShareFolderMemory::load(paths.data_dir.join(SHELL_STATE_FILE));
    let config = SupervisorConfig::for_build(&paths)?;
    let supervisor = Arc::new(Supervisor::start(
        config,
        Arc::new(TauriEvents(handle.clone())),
    ));
    app.manage(supervisor.clone());
    app.manage(Dispatcher {
        allowlist: Allowlist::generated(),
        origins: origins.clone(),
        forwarder: supervisor.clone(),
        picker: DialogPicker(handle.clone()),
        confirmer: DialogConfirmer(handle.clone()),
        confirmations: ConfirmationGate::default(),
        share,
    });

    let window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_LABEL)
        .cloned()
        .ok_or("the main window is not configured")?;
    let mut builder = WebviewWindowBuilder::from_config(&handle, &window_config)?
        // The E2E build never shows its window.
        .visible(window_config.visible && !cfg!(feature = "e2e"));
    // Passed to WebView2 directly: an elevated host ignores the environment overrides.
    if let Some(arguments) =
        main_window_browser_arguments(cfg!(feature = "e2e"), std::env::var_os(E2E_CDP_PORT_VAR))
    {
        builder = builder.additional_browser_args(&arguments);
    }
    if cfg!(feature = "e2e")
        && let Some(profile) = std::env::var_os(E2E_WEBVIEW_DATA_DIR_VAR)
    {
        builder = builder.data_directory(PathBuf::from(profile));
    }
    builder
        // Installed at creation, before any content can ask.
        .on_permission_request(|_, kind| permission_response(&kind))
        .on_navigation(move |url| {
            let allowed = origins.contains(url);
            if !allowed {
                eprintln!("[verdict-shell] blocked navigation to {url}");
            }
            allowed
        })
        .on_new_window(|url, _features| {
            eprintln!("[verdict-shell] blocked a new window for {url}");
            NewWindowResponse::Deny
        })
        .on_page_load(move |window, payload| {
            // Status events sent before the renderer subscribed are replayed on load.
            if payload.event() == PageLoadEvent::Finished
                && let Some(status) = supervisor.status()
            {
                let _ = window.emit_to(MAIN_LABEL, ENGINE_STATUS, status);
            }
        })
        .build()?;
    Ok(())
}

/// Builds and runs the desktop shell. Exits with status 1 if start-up fails (for example when a
/// release build is missing its bundled Node or engine).
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![engine_call])
        .setup(setup)
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            eprintln!("[verdict-shell] the Verdict desktop shell failed to start: {error}");
            std::process::exit(1);
        }
    };
    app.run(|app, event| {
        if let RunEvent::Exit = event
            && let Some(supervisor) = app.try_state::<Arc<Supervisor>>()
        {
            supervisor.shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    use tauri::utils::acl::ExecutionContext;
    use tauri::utils::acl::capability::Capability;
    use tauri::utils::acl::manifest::Manifest;
    use tauri::utils::acl::resolved::Resolved;
    use tauri::utils::platform::Target;

    #[test]
    fn every_permission_request_is_denied() {
        for kind in [
            PermissionKind::Camera,
            PermissionKind::Microphone,
            PermissionKind::Geolocation,
            PermissionKind::Notifications,
            PermissionKind::ClipboardRead,
            PermissionKind::Other,
        ] {
            assert!(
                matches!(permission_response(&kind), PermissionResponse::Deny),
                "{kind:?}"
            );
        }
    }

    #[test]
    fn only_a_valid_e2e_port_becomes_a_debugging_argument() {
        assert_eq!(
            e2e_webview_arguments(Some("9333".into())),
            Some(format!(
                "{WRY_DEFAULT_BROWSER_ARGS} --remote-debugging-port=9333"
            ))
        );
        for invalid in ["", "0", "70000", "9333 --foo", "--remote-debugging-port=1"] {
            assert_eq!(
                e2e_webview_arguments(Some(invalid.into())),
                None,
                "{invalid}"
            );
        }
        assert_eq!(e2e_webview_arguments(None), None);
    }

    #[test]
    fn a_release_build_never_passes_a_debugging_argument() {
        for request in [Some("9333"), Some("--remote-debugging-port=9333"), None] {
            assert_eq!(
                main_window_browser_arguments(false, request.map(Into::into)),
                None,
                "{request:?}"
            );
        }
        // The E2E build keeps its CDP port.
        assert_eq!(
            main_window_browser_arguments(true, Some("9333".into())),
            e2e_webview_arguments(Some("9333".into()))
        );
    }

    /// The window and bundle configuration a release is built from (`tauri.conf.json` plus the
    /// overlay `tauri.bundle.conf.json`) never asks WebView2 for extra arguments or devtools,
    /// and the shell does not enable Tauri's `devtools` feature.
    #[test]
    fn the_release_configuration_requests_no_webview_debugging() {
        for (name, source) in [
            ("tauri.conf.json", include_str!("../tauri.conf.json")),
            (
                "tauri.bundle.conf.json",
                include_str!("../tauri.bundle.conf.json"),
            ),
        ] {
            let config: Value = serde_json::from_str(source).unwrap();
            for window in config["app"]["windows"].as_array().into_iter().flatten() {
                assert!(
                    window.get("additionalBrowserArgs").is_none(),
                    "{name}: a window sets browser arguments"
                );
                assert_ne!(window.get("devtools"), Some(&Value::Bool(true)), "{name}");
            }
            assert!(!source.contains("remote-debugging"), "{name}");
            assert!(!source.contains(WEBVIEW2_ARGUMENTS_VAR), "{name}");
        }
        let manifest = include_str!("../Cargo.toml");
        let tauri = manifest
            .lines()
            .find(|line| line.starts_with("tauri = "))
            .unwrap();
        assert!(!tauri.contains("devtools"), "{tauri}");
    }

    /// The folder-picker preset of the E2E build is compiled only with the `e2e` feature: its
    /// module and its single call site are both behind `#[cfg(feature = "e2e")]`, so a release
    /// build has no path that answers the picker without the native dialog. (The packaged smoke
    /// also scans the installed executable for the preset's variable name.)
    #[test]
    fn the_folder_preset_exists_only_in_the_e2e_build() {
        let source = include_str!("lib.rs");
        let gate = "#[cfg(feature = \"e2e\")]";
        let lines: Vec<&str> = source.lines().map(str::trim).collect();
        let uses: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter(|(_, line)| {
                !line.starts_with("//")
                    && !line.contains("line.contains(")
                    && (line.contains("mod e2e_hooks") || line.contains("e2e_hooks::"))
            })
            .map(|(index, _)| index)
            .collect();
        assert_eq!(uses.len(), 2, "one module declaration and one call site");
        for index in uses {
            assert_eq!(
                lines[index - 1],
                gate,
                "line {}: {}",
                index + 1,
                lines[index]
            );
        }
        #[cfg(not(feature = "e2e"))]
        assert!(
            !source.contains(concat!("VERDICT_E2E_", "PICK_FOLDER")),
            "the preset variable is named outside the e2e module"
        );
    }

    const ENV_HELPER: &str = "VERDICT_SANITIZE_ENV_HELPER";

    /// Runs `sanitize_environment` in a fresh single-threaded process; see
    /// `inherited_inspector_settings_are_removed_at_start_up`.
    #[test]
    #[ignore = "helper process for the environment test"]
    fn sanitize_environment_helper() {
        if std::env::var_os(ENV_HELPER).is_none() {
            return;
        }
        // SAFETY: the helper runs this one test on its own.
        unsafe { sanitize_environment() };
        for name in [
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
            "WEBKIT_INSPECTOR_HTTP_SERVER",
            "NODE_OPTIONS",
            "NODE_INSPECT_RESUME_ON_START",
        ] {
            assert!(std::env::var_os(name).is_none(), "{name} survived");
        }
        // Only the E2E build keeps WebKitWebDriver's automation channel.
        assert_eq!(
            std::env::var_os("WEBKIT_INSPECTOR_SERVER").is_some(),
            cfg!(feature = "e2e"),
            "WEBKIT_INSPECTOR_SERVER"
        );
        assert_eq!(std::env::var_os(E2E_CDP_PORT_VAR).unwrap(), "9334");
    }

    #[test]
    fn a_release_build_removes_every_inspector_variable() {
        let release: Vec<_> = removed_inspector_variables(false).collect();
        assert_eq!(
            release,
            [
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
                "WEBKIT_INSPECTOR_SERVER",
                "WEBKIT_INSPECTOR_HTTP_SERVER",
            ]
        );
        let e2e: Vec<_> = removed_inspector_variables(true).collect();
        assert_eq!(
            e2e,
            [
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
                "WEBKIT_INSPECTOR_HTTP_SERVER",
            ]
        );
    }

    #[test]
    fn inherited_inspector_settings_are_removed_at_start_up() {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "tests::sanitize_environment_helper",
                "--exact",
                "--ignored",
                "--test-threads=1",
            ])
            .env(ENV_HELPER, "1")
            .env(WEBVIEW2_ARGUMENTS_VAR, "--remote-debugging-port=9333")
            .env("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", "verdict-test")
            .env("WEBKIT_INSPECTOR_SERVER", "127.0.0.1:9333")
            .env("WEBKIT_INSPECTOR_HTTP_SERVER", "127.0.0.1:9333")
            .env("NODE_OPTIONS", "--inspect=127.0.0.1:9333")
            .env("NODE_INSPECT_RESUME_ON_START", "1")
            .env_remove("VERDICT_E2E_UNSANITIZED_WEBVIEW2")
            .env(E2E_CDP_PORT_VAR, "9334")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "the helper found a debugging variable");
    }

    const ACL_MANIFESTS: &str = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
    const CAPABILITIES: &str = include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"));

    #[test]
    fn the_resolved_capability_set_is_exactly_the_one_in_the_spec() {
        let acl: BTreeMap<String, Manifest> = serde_json::from_str(ACL_MANIFESTS).unwrap();
        let capabilities: BTreeMap<String, Capability> =
            serde_json::from_str(CAPABILITIES).unwrap();
        assert_eq!(capabilities.keys().collect::<Vec<_>>(), ["main"]);
        let main = &capabilities["main"];
        assert!(main.local);
        assert!(main.remote.is_none(), "no remote URLs");

        let resolved = Resolved::resolve(&acl, capabilities, Target::current()).unwrap();
        assert!(
            resolved.has_app_acl,
            "engine_call needs an explicit permission"
        );
        assert!(resolved.denied_commands.is_empty());
        assert_eq!(
            resolved
                .allowed_commands
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            [
                "engine_call",
                "plugin:event|listen",
                "plugin:event|unlisten"
            ]
        );
        for (command, grants) in &resolved.allowed_commands {
            for grant in grants {
                assert!(
                    matches!(grant.context, ExecutionContext::Local),
                    "{command} is granted to a remote origin"
                );
                let windows: Vec<String> = grant.windows.iter().map(ToString::to_string).collect();
                assert_eq!(windows, ["main"], "{command}");
                assert!(grant.webviews.is_empty(), "{command}");
            }
        }
    }
}
