//! Test hooks of the E2E build only. This module is compiled with the `e2e` cargo feature and
//! nowhere else: a release build contains none of it (see
//! `tests::the_folder_preset_exists_only_in_the_e2e_build` in `lib.rs`, and the packaged smoke,
//! which scans the installed executable for [`PICK_FOLDER_FILE_VAR`]).
//!
//! The E2E window is never shown, so a native folder picker could neither be seen nor answered.
//! Instead, the test names a file whose content answers `shell.pickFolder`.

use std::path::Path;

/// E2E build only: a file whose first line answers every `shell.pickFolder` call. An empty
/// first line answers "cancelled".
pub const PICK_FOLDER_FILE_VAR: &str = "VERDICT_E2E_PICK_FOLDER_FILE";

/// The preset answer to `shell.pickFolder`, or `None` when no preset file is configured (the
/// native picker opens as usual).
pub fn preset_folder() -> Option<Result<Option<String>, String>> {
    let file = std::env::var_os(PICK_FOLDER_FILE_VAR)?;
    Some(read_preset(Path::new(&file)))
}

/// Reads a preset file: its first line, trimmed; an empty line means "cancelled". The answer
/// must be an absolute path, as the native picker would return.
pub fn read_preset(file: &Path) -> Result<Option<String>, String> {
    let content = std::fs::read_to_string(file)
        .map_err(|error| format!("the E2E folder preset cannot be read: {error}"))?;
    let line = content.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        return Ok(None);
    }
    if !Path::new(line).is_absolute() {
        return Err("the E2E folder preset is not an absolute path".into());
    }
    Ok(Some(line.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    fn preset(content: &str) -> (std::path::PathBuf, Result<Option<String>, String>) {
        let dir = std::env::temp_dir().join(format!(
            "verdict-e2e-preset-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("pick-folder.txt");
        std::fs::write(&file, content).unwrap();
        let answer = read_preset(&file);
        std::fs::remove_dir_all(&dir).unwrap();
        (file, answer)
    }

    #[test]
    fn the_first_line_answers_the_picker() {
        let absolute = std::env::temp_dir().join("verdict-project");
        let absolute = absolute.to_str().unwrap();
        let (_, answer) = preset(&format!("  {absolute}  \nignored\n"));
        assert_eq!(answer, Ok(Some(absolute.to_owned())));
    }

    #[test]
    fn an_empty_preset_cancels() {
        assert_eq!(preset("").1, Ok(None));
        assert_eq!(preset("\n/ignored").1, Ok(None));
    }

    #[test]
    fn a_relative_or_missing_preset_is_an_error() {
        assert!(preset("relative/folder").1.is_err());
        let missing = std::env::temp_dir().join("verdict-e2e-preset-missing/none.txt");
        assert!(read_preset(&missing).is_err());
    }
}
