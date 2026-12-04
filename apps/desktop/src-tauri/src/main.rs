// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // SAFETY: first statement of `main`; no other thread exists yet.
    unsafe { verdict_desktop_lib::sanitize_environment() };
    verdict_desktop_lib::run();
}
