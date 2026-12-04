//! Methods the shell handles itself. Their params never reach the engine's Zod validation, so
//! they are validated here before any plugin is invoked, with the same rules as the shared
//! contract.

use serde_json::Value;

/// `shell.pickFolder`: open the native folder picker.
pub const PICK_FOLDER: &str = "shell.pickFolder";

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
