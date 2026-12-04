//! The method allowlist, generated at build time from the engine contract in `packages/shared`.
//!
//! Exposure is opt-in: only `renderer` methods are forwarded to the sidecar and only `shell-local`
//! methods are handled by the shell. Anything else, including `internal` engine methods, is
//! rejected before it reaches the sidecar.

use std::collections::BTreeMap;

use serde::Deserialize;

/// The generated `engine-methods.json`, validated and copied to `OUT_DIR` by `build.rs`.
const GENERATED: &str = include_str!(concat!(env!("OUT_DIR"), "/engine-methods.json"));

/// How a method may be reached from the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Exposure {
    /// Forwarded to the engine sidecar.
    Renderer,
    /// Handled by the Rust shell itself; never reaches the sidecar.
    ShellLocal,
    /// Engine-only. Never part of the allowlist.
    Internal,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    name: String,
    exposure: Exposure,
}

/// The methods the renderer may call, with their exposure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Allowlist {
    methods: BTreeMap<String, Exposure>,
}

impl Allowlist {
    /// Parses a generated method list. `internal` entries are dropped.
    ///
    /// # Errors
    ///
    /// Returns an error if the JSON is not an array of `{ name, exposure }` objects.
    pub fn from_json(json: &str) -> Result<Self, serde_json::Error> {
        let entries: Vec<Entry> = serde_json::from_str(json)?;
        let methods = entries
            .into_iter()
            .filter(|entry| entry.exposure != Exposure::Internal)
            .map(|entry| (entry.name, entry.exposure))
            .collect();
        Ok(Self { methods })
    }

    /// The allowlist embedded at build time.
    ///
    /// # Panics
    ///
    /// Panics if the embedded file is invalid, which `build.rs` already rules out.
    #[must_use]
    pub fn generated() -> Self {
        Self::from_json(GENERATED).expect("build.rs validates the embedded method allowlist")
    }

    /// The exposure of `method`, or `None` if the renderer may not call it.
    #[must_use]
    pub fn exposure(&self, method: &str) -> Option<Exposure> {
        self.methods.get(method).copied()
    }

    /// Iterates over the allowed methods in name order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, Exposure)> {
        self.methods
            .iter()
            .map(|(name, exposure)| (name.as_str(), *exposure))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = r#"[
        { "name": "engine.ping", "exposure": "renderer" },
        { "name": "shell.pickFolder", "exposure": "shell-local" }
    ]"#;

    const FIXTURE_WITH_INTERNAL: &str = r#"[
        { "name": "engine.ping", "exposure": "renderer" },
        { "name": "engine.shutdown", "exposure": "internal" },
        { "name": "engine.health", "exposure": "internal" },
        { "name": "shell.pickFolder", "exposure": "shell-local" }
    ]"#;

    #[test]
    fn parses_renderer_and_shell_local_methods() {
        let allowlist = Allowlist::from_json(FIXTURE).unwrap();
        assert_eq!(allowlist.exposure("engine.ping"), Some(Exposure::Renderer));
        assert_eq!(
            allowlist.exposure("shell.pickFolder"),
            Some(Exposure::ShellLocal)
        );
        assert_eq!(allowlist.exposure("engine.run"), None);
    }

    #[test]
    fn adding_an_internal_method_leaves_the_allowlist_unchanged() {
        let without = Allowlist::from_json(FIXTURE).unwrap();
        let with = Allowlist::from_json(FIXTURE_WITH_INTERNAL).unwrap();
        assert_eq!(without, with);
        assert_eq!(with.exposure("engine.shutdown"), None);
        assert_eq!(with.exposure("engine.health"), None);
    }

    #[test]
    fn rejects_unknown_exposures_and_fields() {
        assert!(Allowlist::from_json(r#"[{ "name": "x", "exposure": "public" }]"#).is_err());
        assert!(
            Allowlist::from_json(r#"[{ "name": "x", "exposure": "renderer", "extra": 1 }]"#)
                .is_err()
        );
    }

    #[test]
    fn the_generated_allowlist_never_contains_internal_methods() {
        let generated = Allowlist::generated();
        assert!(
            generated
                .iter()
                .all(|(_, exposure)| exposure != Exposure::Internal)
        );
        assert_eq!(generated.exposure("engine.shutdown"), None);
    }
}
