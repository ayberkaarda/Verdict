use std::collections::BTreeSet;
use std::path::PathBuf;
use std::{env, fs};

use serde::Deserialize;

/// The method allowlist generated from the engine contract in `packages/shared`.
const ENGINE_METHODS: &str = "generated/engine-methods.json";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MethodEntry {
    name: String,
    exposure: String,
}

fn main() {
    embed_engine_methods();

    // `engine_call` is declared in the app manifest, so it needs the explicit
    // `allow-engine-call` permission in a capability before the renderer can invoke it.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["engine_call"])),
    )
    .expect("failed to run the tauri build script");
}

/// Validates the generated allowlist and copies it to `OUT_DIR`, where the shell embeds it.
fn embed_engine_methods() {
    println!("cargo:rerun-if-changed={ENGINE_METHODS}");
    let source = fs::read_to_string(ENGINE_METHODS).unwrap_or_else(|error| {
        panic!(
            "cannot read {ENGINE_METHODS} ({error}); it is generated from the engine contract in packages/shared"
        )
    });
    let entries: Vec<MethodEntry> = serde_json::from_str(&source)
        .unwrap_or_else(|error| panic!("{ENGINE_METHODS} is not a valid method list: {error}"));

    let mut names = BTreeSet::new();
    for entry in &entries {
        assert!(
            !entry.name.is_empty() && entry.name.len() <= 128,
            "{ENGINE_METHODS}: invalid method name {:?}",
            entry.name
        );
        assert!(
            matches!(
                entry.exposure.as_str(),
                "renderer" | "shell-local" | "internal"
            ),
            "{ENGINE_METHODS}: unknown exposure {:?} for {}",
            entry.exposure,
            entry.name
        );
        assert!(
            names.insert(entry.name.as_str()),
            "{ENGINE_METHODS}: duplicate method {}",
            entry.name
        );
    }

    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR is set by cargo"));
    fs::write(out_dir.join("engine-methods.json"), source)
        .expect("failed to write the embedded method allowlist");
}
