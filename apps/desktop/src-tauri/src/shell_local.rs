//! Methods the shell handles itself. Their params never reach the engine's Zod validation, so
//! they are validated here before any plugin is invoked.

use serde::Deserialize;
use serde_json::Value;

/// `shell.pickFolder`: open the native folder picker.
pub const PICK_FOLDER: &str = "shell.pickFolder";

/// Longest accepted dialog title, in characters.
pub const MAX_TITLE_CHARS: usize = 120;

/// Validated params of `shell.pickFolder`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PickFolderParams {
    /// Dialog title.
    #[serde(default)]
    pub title: Option<String>,
}

impl PickFolderParams {
    /// Parses and checks the params. Missing or `null` params mean "no options".
    ///
    /// # Errors
    ///
    /// Returns a message for unknown fields, wrong types, an over-long title or control
    /// characters in the title.
    pub fn parse(params: Option<&Value>) -> Result<Self, String> {
        let parsed = match params {
            None | Some(Value::Null) => Self::default(),
            // serde would also accept a struct as an array; only an object is valid here.
            Some(value @ Value::Object(_)) => {
                Self::deserialize(value).map_err(|error| error.to_string())?
            }
            Some(_) => return Err("params must be an object".into()),
        };
        if let Some(title) = &parsed.title {
            if title.chars().count() > MAX_TITLE_CHARS {
                return Err(format!("title is longer than {MAX_TITLE_CHARS} characters"));
            }
            if title.chars().any(char::is_control) {
                return Err("title contains control characters".into());
            }
        }
        Ok(parsed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_empty_and_titled_params() {
        assert_eq!(
            PickFolderParams::parse(None),
            Ok(PickFolderParams::default())
        );
        assert_eq!(
            PickFolderParams::parse(Some(&Value::Null)),
            Ok(PickFolderParams::default())
        );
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
            json!({ "title": "a".repeat(MAX_TITLE_CHARS + 1) }),
            json!({ "title": "line\nbreak" }),
            json!({ "title": "nul\u{0}" }),
            json!("C:\\"),
            json!([]),
            json!(true),
        ] {
            assert!(
                PickFolderParams::parse(Some(&invalid)).is_err(),
                "{invalid} was accepted"
            );
        }
    }
}
