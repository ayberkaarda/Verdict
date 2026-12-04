//! Caller validation for `engine_call`.
//!
//! Capabilities say what may be called, not by whom: the command itself checks that the calling
//! webview is `main` and that its current URL has the app's own origin.

use tauri::Url;

/// The only window (and webview) label that may call the engine.
pub const MAIN_LABEL: &str = "main";

/// An origin as scheme, host and port. Compared exactly, so `tauri://localhost` (an opaque origin
/// in the URL standard) can be matched as well.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppOrigin {
    scheme: String,
    host: Option<String>,
    port: Option<u16>,
}

impl AppOrigin {
    /// The origin of `url`.
    #[must_use]
    pub fn of(url: &Url) -> Self {
        Self {
            scheme: url.scheme().to_owned(),
            host: url.host_str().map(str::to_owned),
            port: url.port_or_known_default(),
        }
    }

    /// Parses an origin from a URL string.
    ///
    /// # Panics
    ///
    /// Panics on an invalid URL; only used with constants and the configured dev URL.
    #[must_use]
    pub fn parse(url: &str) -> Self {
        Self::of(&Url::parse(url).expect("valid origin URL"))
    }
}

/// The origins the renderer may run on.
#[derive(Debug, Clone)]
pub struct AllowedOrigins(Vec<AppOrigin>);

impl AllowedOrigins {
    /// The bundled app's origin on this platform (`http://tauri.localhost` on Windows,
    /// `tauri://localhost` elsewhere).
    #[must_use]
    pub fn production() -> Self {
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        Self(vec![AppOrigin::parse(origin)])
    }

    /// Only the dev server origin (development builds load the renderer from Vite).
    #[must_use]
    pub fn dev_server(url: &Url) -> Self {
        Self(vec![AppOrigin::of(url)])
    }

    /// Whether `url` has one of the allowed origins.
    #[must_use]
    pub fn contains(&self, url: &Url) -> bool {
        let origin = AppOrigin::of(url);
        self.0.contains(&origin)
    }
}

/// Why a caller was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallerRejection {
    /// The call came from another webview.
    WrongWebview(String),
    /// The webview's current URL is not the app's origin.
    WrongOrigin(String),
    /// The webview's URL could not be read.
    UnknownUrl,
}

impl std::fmt::Display for CallerRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WrongWebview(label) => write!(f, "webview {label:?} may not call the engine"),
            Self::WrongOrigin(url) => write!(f, "{url} is not the app's origin"),
            Self::UnknownUrl => f.write_str("the caller's URL is unknown"),
        }
    }
}

/// Checks that the call comes from the `main` webview on an allowed origin.
///
/// # Errors
///
/// Returns why the caller was refused.
pub fn validate_caller(
    webview_label: &str,
    window_label: &str,
    url: Option<&Url>,
    allowed: &AllowedOrigins,
) -> Result<(), CallerRejection> {
    if webview_label != MAIN_LABEL || window_label != MAIN_LABEL {
        return Err(CallerRejection::WrongWebview(webview_label.to_owned()));
    }
    let url = url.ok_or(CallerRejection::UnknownUrl)?;
    if allowed.contains(url) {
        Ok(())
    } else {
        Err(CallerRejection::WrongOrigin(url.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn accepts_the_main_webview_on_the_app_origin() {
        let allowed = AllowedOrigins::production();
        let app = if cfg!(windows) {
            "http://tauri.localhost/index.html"
        } else {
            "tauri://localhost/"
        };
        assert_eq!(
            validate_caller("main", "main", Some(&url(app)), &allowed),
            Ok(())
        );
    }

    #[test]
    fn rejects_another_webview_or_window() {
        let allowed = AllowedOrigins::production();
        let app = url("http://tauri.localhost/");
        assert!(matches!(
            validate_caller("other", "main", Some(&app), &allowed),
            Err(CallerRejection::WrongWebview(_))
        ));
        assert!(matches!(
            validate_caller("main", "popup", Some(&app), &allowed),
            Err(CallerRejection::WrongWebview(_))
        ));
    }

    #[test]
    fn rejects_urls_outside_the_app_origin() {
        let allowed = AllowedOrigins::production();
        for foreign in [
            "https://tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://evil.test/",
            "http://tauri.localhost.evil.test/",
            "tauri://evil/",
            "http://localhost:5173/",
            "data:text/html,hi",
            "about:blank",
        ] {
            let other_platform = if cfg!(windows) {
                "tauri://localhost/"
            } else {
                "http://tauri.localhost/"
            };
            for candidate in [foreign, other_platform] {
                assert!(
                    matches!(
                        validate_caller("main", "main", Some(&url(candidate)), &allowed),
                        Err(CallerRejection::WrongOrigin(_))
                    ),
                    "{candidate} was accepted"
                );
            }
        }
        assert_eq!(
            validate_caller("main", "main", None, &allowed),
            Err(CallerRejection::UnknownUrl)
        );
    }

    #[test]
    fn development_allows_only_the_dev_server_origin() {
        let allowed = AllowedOrigins::dev_server(&url("http://localhost:5173"));
        assert_eq!(
            validate_caller(
                "main",
                "main",
                Some(&url("http://localhost:5173/x")),
                &allowed
            ),
            Ok(())
        );
        for foreign in [
            "http://localhost:5174/",
            "http://127.0.0.1:5173/",
            "http://tauri.localhost/",
        ] {
            assert!(validate_caller("main", "main", Some(&url(foreign)), &allowed).is_err());
        }
    }
}
