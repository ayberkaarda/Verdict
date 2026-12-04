//! Best-effort masking of secrets in the sidecar's stderr tail before it reaches the renderer.
//!
//! The engine's own redactor (SPEC §11.1) covers everything the engine writes on purpose. The
//! stderr tail is different: it can hold a crash message or a stack trace from any dependency,
//! so the shell masks the common credential shapes itself before the tail leaves Rust.

use std::sync::LazyLock;

use regex::Regex;

/// The replacement for a masked value.
pub const MASK: &str = "[redacted]";

struct Rule {
    pattern: Regex,
    replacement: &'static str,
}

fn rule(pattern: &str, replacement: &'static str) -> Rule {
    Rule {
        pattern: Regex::new(pattern).expect("redaction patterns are valid"),
        replacement,
    }
}

static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    vec![
        // PEM private keys, including a block cut off by the start or end of the tail.
        rule(
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z)",
            "[redacted private key]",
        ),
        // Credentials inside URLs: scheme://user:password@host.
        rule(
            r"(?i)\b([a-z][a-z0-9+.-]*://)[^\s:/@]+:[^\s/@]+@",
            "${1}[redacted]@",
        ),
        // Authorization header values.
        rule(
            r"(?i)\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}",
            "${1} [redacted]",
        ),
        // key=value, key: value and "key": "value" for secret-looking keys.
        rule(
            r#"(?i)((?:api[_-]?key|apikey|secret|token|password|passwd|pwd|credential|private[_-]?key|access[_-]?key)[\w-]*["']?\s*[:=]\s*["']?)[^\s"',;&}]+"#,
            "${1}[redacted]",
        ),
        // Well-known token formats.
        rule(
            r"\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,})\b",
            MASK,
        ),
    ]
});

/// Masks credential-shaped substrings in `text`.
#[must_use]
pub fn redact(text: &str) -> String {
    let mut text = text.to_owned();
    for rule in RULES.iter() {
        if rule.pattern.is_match(&text) {
            text = rule
                .pattern
                .replace_all(&text, rule.replacement)
                .into_owned();
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_common_credential_shapes() {
        let cases = [
            (
                "Error: request failed: Authorization: Bearer abcdefghijklmnop.qrstuv",
                "Authorization: Bearer [redacted]",
            ),
            (
                "OPENAI_API_KEY=sk-proj-0123456789abcdefABCDEF",
                "OPENAI_API_KEY=[redacted]",
            ),
            (
                "using key sk-ant-0123456789abcdefABCDEF",
                "using key [redacted]",
            ),
            (
                r#"config { "password": "hunter2hunter2" }"#,
                r#""password": "[redacted]""#,
            ),
            (
                "connect postgres://admin:s3cret@db.internal:5432/app",
                "postgres://[redacted]@db.internal",
            ),
            (
                "token ghp_0123456789abcdefghijABCDEFGHIJ",
                "token [redacted]",
            ),
            ("aws AKIAABCDEFGHIJKLMNOP", "aws [redacted]"),
        ];
        for (input, expected) in cases {
            let output = redact(input);
            assert!(output.contains(expected), "{input:?} -> {output:?}");
        }
    }

    #[test]
    fn masks_private_keys_even_when_cut_off() {
        let whole = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\nafter";
        assert_eq!(redact(whole), "before\n[redacted private key]\nafter");
        let cut = "boom\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAAS";
        assert_eq!(redact(cut), "boom\n[redacted private key]");
    }

    #[test]
    fn leaves_ordinary_diagnostics_alone() {
        let text = "TypeError: Cannot read properties of undefined (reading 'id')\n    at handler (file:///app/main.js:10:5)\nfixture crashing with code 3";
        assert_eq!(redact(text), text);
    }
}
