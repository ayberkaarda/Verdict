fn main() {
    // `engine_call` is declared in the app manifest, so it needs the explicit
    // `allow-engine-call` permission in a capability before the renderer can invoke it.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["engine_call"])),
    )
    .expect("failed to run the tauri build script");
}
