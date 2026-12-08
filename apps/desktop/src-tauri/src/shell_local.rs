//! Methods the shell handles itself. Their params never reach the engine's Zod validation, so
//! they are validated here before any plugin is invoked, with the same rules as the shared
//! contract.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use crate::probe_confirm::ConfirmationGate;

/// `shell.pickFolder`: open the native folder picker.
pub const PICK_FOLDER: &str = "shell.pickFolder";
/// `shell.runs.share`: share a run's report into a folder the shell chooses (SPEC §9.8).
pub const SHARE_REPORT: &str = "shell.runs.share";
/// `shell.runs.shareFolder`: the remembered share folder, for display.
pub const SHARE_FOLDER: &str = "shell.runs.shareFolder";
/// Engine-only: write the report bundle (sent by the shell with the folder it chose).
pub const ENGINE_SHARE_REPORT: &str = "engine.runs.share";
/// The folder picker's title when choosing where reports go.
pub const SHARE_PICKER_TITLE: &str = "Choose where to save the report";

/// Longest accepted folder path, in UTF-16 code units (the contract's `FolderParam`).
const MAX_FOLDER_UTF16_UNITS: usize = 4096;

/// Longest accepted dialog title, in UTF-16 code units (Zod's `string().max(120)` counts
/// JavaScript string length).
pub const MAX_TITLE_UTF16_UNITS: usize = 120;

/// Validated params of `shell.pickFolder`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PickFolderParams {
    /// Dialog title.
    pub title: Option<String>,
}

impl PickFolderParams {
    /// Parses and checks the params against the contract
    /// `z.strictObject({ title: z.string().max(120).optional() })`: params must be an object
    /// (missing or `null` params are rejected), the only known key is `title`, and `title`, when
    /// present, must be a string (an explicit `null` is rejected) of at most 120 UTF-16 code
    /// units. The shell additionally refuses control characters in the title.
    ///
    /// # Errors
    ///
    /// Returns a message for a non-object, unknown fields, a wrong type, an over-long title or
    /// control characters in the title.
    pub fn parse(params: Option<&Value>) -> Result<Self, String> {
        let Some(Value::Object(object)) = params else {
            return Err("params must be an object".into());
        };
        if let Some(unknown) = object.keys().find(|key| key.as_str() != "title") {
            let unknown: String = unknown.chars().take(64).collect();
            return Err(format!("unknown field {unknown:?}"));
        }
        let title = match object.get("title") {
            None => None,
            Some(Value::String(title)) => Some(title),
            Some(_) => return Err("title must be a string".into()),
        };
        if let Some(title) = title {
            if title.encode_utf16().count() > MAX_TITLE_UTF16_UNITS {
                return Err(format!(
                    "title is longer than {MAX_TITLE_UTF16_UNITS} characters"
                ));
            }
            if title.chars().any(char::is_control) {
                return Err("title contains control characters".into());
            }
        }
        Ok(Self {
            title: title.cloned(),
        })
    }
}

/// Validated params of `shell.runs.share`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareReportParams {
    pub run_id: String,
    /// Ask for a folder even when one is remembered.
    pub choose_folder: bool,
}

impl ShareReportParams {
    /// Parses `{ runId, chooseFolder? }` (no other key) like the contract: `runId` matches
    /// `HistoryIdSchema` (`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`), `chooseFolder` is a boolean.
    ///
    /// # Errors
    ///
    /// Returns a message for a non-object, unknown fields (a `destination` among them), a bad run
    /// id or a non-boolean `chooseFolder`.
    pub fn parse(params: Option<&Value>) -> Result<Self, String> {
        let object = object(params)?;
        only_keys(object, &["runId", "chooseFolder"])?;
        let run_id = match object.get("runId") {
            Some(Value::String(id)) if is_history_id(id) => id.clone(),
            Some(Value::String(_)) => {
                return Err("runId must be 1 to 128 letters, digits, '_' or '-'".into());
            }
            _ => return Err("runId must be a string".into()),
        };
        let choose_folder = match object.get("chooseFolder") {
            None => false,
            Some(Value::Bool(choose)) => *choose,
            Some(_) => return Err("chooseFolder must be a boolean".into()),
        };
        Ok(Self {
            run_id,
            choose_folder,
        })
    }

    /// The engine call sent with the chosen folder.
    #[must_use]
    pub fn engine_params(&self, destination: &str) -> Value {
        json!({ "runId": self.run_id, "destination": destination })
    }
}

/// Parses the params of `shell.runs.shareFolder`: an empty object.
///
/// # Errors
///
/// Returns a message for a non-object or any field.
pub fn parse_share_folder_params(params: Option<&Value>) -> Result<(), String> {
    only_keys(object(params)?, &[])
}

/// The answer to `shell.runs.share` when the user dismissed the picker.
#[must_use]
pub fn share_cancelled() -> Value {
    json!({
        "ok": false,
        "code": "cancelled",
        "message": "No folder was chosen; nothing was written.",
        "folder": null,
    })
}

fn is_history_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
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

/// Whether `folder` can be remembered and sent: an absolute path of at most 4096 UTF-16 units
/// without control characters.
fn is_usable_folder(folder: &str) -> bool {
    !folder.is_empty()
        && folder.encode_utf16().count() <= MAX_FOLDER_UTF16_UNITS
        && !folder.chars().any(char::is_control)
        && Path::new(folder).is_absolute()
}

/// The folder reports are shared into, remembered by the shell (never by the renderer) in a small
/// JSON file of its own: `{ "shareFolder": "<absolute path>" }`. One share runs at a time, so a
/// renderer cannot stack folder pickers.
#[derive(Debug, Default)]
pub struct ShareFolderMemory {
    file: Option<PathBuf>,
    folder: Mutex<Option<String>>,
    /// One `shell.runs.share` at a time.
    pub gate: ConfirmationGate,
}

impl ShareFolderMemory {
    /// A memory kept for this process only (tests).
    #[must_use]
    pub fn in_memory(folder: Option<String>) -> Self {
        Self {
            folder: Mutex::new(folder.filter(|folder| is_usable_folder(folder))),
            ..Self::default()
        }
    }

    /// Loads the remembered folder from `file`; a missing, unreadable or invalid file remembers
    /// nothing.
    #[must_use]
    pub fn load(file: PathBuf) -> Self {
        let folder = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| value.get("shareFolder")?.as_str().map(str::to_owned))
            .filter(|folder| is_usable_folder(folder));
        Self {
            file: Some(file),
            folder: Mutex::new(folder),
            gate: ConfirmationGate::default(),
        }
    }

    /// The remembered folder.
    #[must_use]
    pub fn get(&self) -> Option<String> {
        self.folder
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Remembers `folder` (or forgets with `None`) and writes the file. A write failure is logged;
    /// the folder still holds for this session.
    pub fn set(&self, folder: Option<String>) {
        let folder = folder.filter(|folder| is_usable_folder(folder));
        let mut current = self
            .folder
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *current == folder {
            return;
        }
        current.clone_from(&folder);
        drop(current);
        if let Some(file) = &self.file
            && let Err(error) = write_state(file, folder.as_deref())
        {
            eprintln!("[verdict-shell] the share folder could not be saved: {error}");
        }
    }

    /// Forgets the remembered folder if it is `folder`.
    pub fn forget(&self, folder: &str) {
        if self.get().as_deref() == Some(folder) {
            self.set(None);
        }
    }
}

fn write_state(file: &Path, folder: Option<&str>) -> std::io::Result<()> {
    let text = serde_json::to_string(&json!({ "shareFolder": folder }))?;
    let temporary = file.with_extension("json.tmp");
    std::fs::write(&temporary, text)?;
    std::fs::rename(&temporary, file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_empty_and_titled_params() {
        assert_eq!(
            PickFolderParams::parse(Some(&json!({}))),
            Ok(PickFolderParams::default())
        );
        assert_eq!(
            PickFolderParams::parse(Some(&json!({ "title": "Choose a project" }))),
            Ok(PickFolderParams {
                title: Some("Choose a project".into())
            })
        );
    }

    #[test]
    fn rejects_invalid_params() {
        for invalid in [
            json!({ "title": "x", "defaultPath": "C:\\" }),
            json!({ "title": 5 }),
            json!({ "title": null }),
            json!({ "title": "a".repeat(MAX_TITLE_UTF16_UNITS + 1) }),
            json!({ "title": "line\nbreak" }),
            json!({ "title": "nul\u{0}" }),
            json!("C:\\"),
            json!([]),
            json!(true),
            Value::Null,
        ] {
            assert!(
                PickFolderParams::parse(Some(&invalid)).is_err(),
                "{invalid} was accepted"
            );
        }
        assert!(
            PickFolderParams::parse(None).is_err(),
            "missing params are not an object"
        );
    }

    #[test]
    fn parses_share_params_like_the_contract() {
        assert_eq!(
            ShareReportParams::parse(Some(&json!({ "runId": "41" }))),
            Ok(ShareReportParams {
                run_id: "41".into(),
                choose_folder: false
            })
        );
        assert_eq!(
            ShareReportParams::parse(Some(&json!({ "runId": "run_1-a", "chooseFolder": true }))),
            Ok(ShareReportParams {
                run_id: "run_1-a".into(),
                choose_folder: true
            })
        );
        let longest = format!("a{}", "b".repeat(127));
        assert!(ShareReportParams::parse(Some(&json!({ "runId": longest }))).is_ok());
        for invalid in [
            json!({ "runId": "41", "destination": "C:\\out" }),
            json!({ "runId": "41", "chooseFolder": "yes" }),
            json!({ "runId": "41", "chooseFolder": null }),
            json!({ "runId": "" }),
            json!({ "runId": "-41" }),
            json!({ "runId": "../41" }),
            json!({ "runId": "4 1" }),
            json!({ "runId": format!("a{}", "b".repeat(128)) }),
            json!({ "runId": 41 }),
            json!({}),
            json!("41"),
            Value::Null,
        ] {
            assert!(
                ShareReportParams::parse(Some(&invalid)).is_err(),
                "{invalid} was accepted"
            );
        }
        assert!(ShareReportParams::parse(None).is_err());
        assert_eq!(parse_share_folder_params(Some(&json!({}))), Ok(()));
        assert!(parse_share_folder_params(Some(&json!({ "folder": "C:\\" }))).is_err());
        assert!(parse_share_folder_params(None).is_err());
    }

    fn absolute(name: &str) -> String {
        std::env::temp_dir().join(name).to_str().unwrap().to_owned()
    }

    #[test]
    fn the_share_folder_is_remembered_in_the_shell_state_file() {
        let dir = std::env::temp_dir().join(format!("verdict-share-memory-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("shell-state.json");
        let _ = std::fs::remove_file(&file);

        let memory = ShareFolderMemory::load(file.clone());
        assert_eq!(memory.get(), None, "nothing remembered yet");
        let reports = absolute("reports");
        memory.set(Some(reports.clone()));
        assert_eq!(
            ShareFolderMemory::load(file.clone()).get(),
            Some(reports.clone())
        );

        // Only an absolute folder is remembered; another folder is not forgotten by mistake.
        memory.set(Some("relative\\folder".into()));
        assert_eq!(memory.get(), None);
        memory.set(Some(reports.clone()));
        memory.forget(&absolute("other"));
        assert_eq!(memory.get(), Some(reports.clone()));
        memory.forget(&reports);
        assert_eq!(ShareFolderMemory::load(file.clone()).get(), None);

        // A damaged or hand-edited file remembers nothing.
        for text in [
            "not json",
            r#"{ "shareFolder": "relative" }"#,
            r#"{ "shareFolder": 5 }"#,
        ] {
            std::fs::write(&file, text).unwrap();
            assert_eq!(ShareFolderMemory::load(file.clone()).get(), None, "{text}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_title_length_is_counted_in_utf16_units_like_the_contract() {
        // U+1F600 is one Unicode scalar but two UTF-16 code units (JavaScript length 2).
        let emoji = "\u{1F600}";
        assert_eq!(emoji.encode_utf16().count(), 2);
        let at_limit = emoji.repeat(MAX_TITLE_UTF16_UNITS / 2);
        assert!(PickFolderParams::parse(Some(&json!({ "title": at_limit }))).is_ok());
        let over = format!("{at_limit}a");
        assert_eq!(over.chars().count(), 61, "far below 120 scalar values");
        assert!(PickFolderParams::parse(Some(&json!({ "title": over }))).is_err());
        // Two-byte UTF-8 characters are one unit each: 120 of them are accepted.
        let accented = "\u{e9}".repeat(MAX_TITLE_UTF16_UNITS);
        assert!(PickFolderParams::parse(Some(&json!({ "title": accented }))).is_ok());
    }
}
