use serde_json::{Value, json};

/// Placeholder reply until the engine proxy and the sidecar supervisor exist.
fn placeholder_reply(method: &str) -> Value {
    json!({ "placeholder": true, "method": method })
}

/// The renderer's only command. It will forward allowlisted methods to the engine sidecar.
#[tauri::command]
fn engine_call(method: String, params: Value) -> Result<Value, String> {
    let _ = params;
    Ok(placeholder_reply(&method))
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
        .run(tauri::generate_context!())
        .expect("failed to run the Verdict desktop shell");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_call_returns_a_placeholder() {
        let reply = engine_call("ping".to_owned(), Value::Null).expect("placeholder reply");
        assert_eq!(reply, json!({ "placeholder": true, "method": "ping" }));
    }
}
