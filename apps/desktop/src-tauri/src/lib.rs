//! Verdict desktop shell: the renderer's only door to the engine.
//!
//! The renderer can call exactly one command, `engine_call`, and listen to `engine://event` and
//! `engine://status`. The shell checks the caller, the method allowlist and the request size,
//! builds the JSON-RPC envelope, and supervises the engine sidecar.

pub mod allowlist;
pub mod caller;
pub mod engine_call;
pub mod ndjson;
pub mod process;
pub mod rpc;
pub mod shell_local;
pub mod supervisor;

#[cfg(test)]
mod test_support;

use std::sync::Arc;

use serde_json::Value;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

use crate::allowlist::Allowlist;
use crate::caller::{AllowedOrigins, MAIN_LABEL};
use crate::engine_call::{Caller, Dispatcher, EngineCallError, ErrorCode, FolderPicker};
use crate::rpc::Notification;
use crate::shell_local::PickFolderParams;
use crate::supervisor::{EngineStatus, Supervisor, SupervisorConfig, SupervisorEvents};

/// Engine notifications, forwarded unchanged as `{ method, params }`.
pub const ENGINE_EVENT: &str = "engine://event";
/// Sidecar lifecycle changes.
pub const ENGINE_STATUS: &str = "engine://status";

type ShellDispatcher = Dispatcher<Arc<Supervisor>, DialogPicker>;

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

fn allowed_origins(app: &AppHandle) -> AllowedOrigins {
    match &app.config().build.dev_url {
        Some(dev_url) if tauri::is_dev() => AllowedOrigins::dev_server(dev_url),
        _ => AllowedOrigins::production(),
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let origins = allowed_origins(&handle);

    let supervisor = Arc::new(Supervisor::start(
        SupervisorConfig::development(),
        Arc::new(TauriEvents(handle.clone())),
    ));
    app.manage(supervisor.clone());
    app.manage(Dispatcher {
        allowlist: Allowlist::generated(),
        origins: origins.clone(),
        forwarder: supervisor.clone(),
        picker: DialogPicker(handle.clone()),
    });

    let window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_LABEL)
        .cloned()
        .ok_or("the main window is not configured")?;
    WebviewWindowBuilder::from_config(&handle, &window_config)?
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

/// Builds and runs the desktop shell.
///
/// # Panics
///
/// Panics if the Tauri application fails to start.
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![engine_call])
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("failed to build the Verdict desktop shell")
        .run(|app, event| {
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

    use tauri::utils::acl::ExecutionContext;
    use tauri::utils::acl::capability::Capability;
    use tauri::utils::acl::manifest::Manifest;
    use tauri::utils::acl::resolved::Resolved;
    use tauri::utils::platform::Target;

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
