# ADR-0008: Active security probes: scope, authorisation and request limits

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Verdict's static scanner can find code patterns and response-header problems, but it cannot confirm several behaviours in a running app. Deep mode therefore needs bounded active checks for verbose errors, reflected XSS, open redirects, IDOR, sessions that survive logout and login rate limiting. Those checks can change application state, use a configured test account, or send synthetic login attempts. A loopback URL alone is not sufficient scope: the run must own or explicitly authorise the origin, and its browser and HTTP clients must stop redirects, cross-origin links and DNS rebinding from moving probes elsewhere.

## Decision

Enforce the probe boundary at three independent layers:

1. `ProbeRunner` checks every target and method, charges each request before dispatch, and limits concurrency and time.
2. The probe `SafeHttpClient` restricts origins, methods and connected peer addresses, and opts into cookies only for authenticated checks.
3. `NetworkPolicy` applies loopback checks, a request guard and dispatch gate to a dedicated probe browser whose resolver can reach only the probe scope; browser redirects are not followed.

Only HTTP(S) loopback origins in the run's `OriginSet` are eligible. Managed origins are eligible without another prompt only when this run started and still owns their listener. Attached and reused origins need per-run authorisation. A managed dev server known to proxy to a non-loopback upstream is treated as attached. The final origin decisions are frozen before the PROBING phase event; a listener is revalidated, and pending in-run questions expire with a short grace period. Authorisation and decline are never stored.

The desktop authorises through a native shell confirmation. Renderer calls use the shell-local `shell.probeAuthorisation.confirm` and `shell.run.startWithProbes` methods; the actual granting engine methods remain engine-only. The renderer can decline an in-run prompt but cannot grant it. MCP probe authority comes only from `verdict mcp --allow-probes <origin>` at server launch. MCP elicitation may gate a Deep run but never grants probes, and tool arguments cannot supply probe origins.

Probe methods are GET and HEAD, with POST only to registered login/logout form actions in the policed browser. API POST and PUT/PATCH/DELETE are refused. The probe HTTP client uses manual redirects, and the browser does not follow redirects. Cookies are an explicit probe-client opt-in. Checks skip URLs whose path or parameters indicate a state-changing action. The six deterministic checks have per-check caps and share a 150-request budget, one in-flight request, 5-second request/action timeouts, 1 MiB response limit and 64 KB inspection limit. The rate-limit check runs last and uses at most 20 failed logins for a synthetic `@example.invalid` user, never the configured account.

Deep runs place `PROBING` after `SCANNING`. Probe findings use source `probe`, category `security`, structural targets and stable rule ids. Exchanges are redacted `http_response` evidence owned by their finding. IDOR neighbour evidence keeps response structure and ownership proof only, never another user's field values. An IDOR result is deterministic and scored only with an ownership signal; otherwise it is shown as unverified and not scored. Probe findings count in the security score. Incomplete probes retain findings already reported and make the security score partial; probes that did not run do not affect the score. Migration `0006_probing_phase` adds the persisted phase.

## Alternatives considered

- **Run probes in `SCANNING`:** rejected because the static scan should remain read-only and probe authorisation and budget have different lifecycle rules.
- **Store authorisation:** rejected because consent to active requests must apply to one run and one exact origin only.
- **Use MCP elicitation as probe consent:** rejected because elicitation availability and answers are controlled by the MCP client, which may be influenced by untrusted content. The launch flag is the authority boundary.
- **Use renderer-only consent:** rejected because renderer code must not be able to grant a network capability. The native shell dialog is the granting boundary.
- **Require a second test account for IDOR:** rejected because many local apps have only one configured test account. Without a deterministic ownership signal, the result is left unverified and excluded from scoring.

## Consequences

- Deep runs can verify selected runtime security behaviours while Quick and Standard remain probe-free.
- A managed Deep run needs no second dialog for a listener it starts and verifies. Attached and reused targets require explicit, per-run consent; desktop consent is shown by the native shell.
- CLI users can grant loopback origins with repeatable `--allow-probes`; uncovered origins prompt only in a TTY and otherwise are declined. MCP grants only origins named at launch.
- Probe work has a clear phase, bounded shared and per-check budgets, persisted per-probe summaries and finding-owned evidence.
- Probe findings are deterministic; they do not consume model calls. Incomplete probe coverage is visible in the health breakdown.

## Residual risks

- Logout and the synthetic failed-login attempts have app-side effects. A logged-in probe can also use the configured test account for the login/logout checks after the app's other tests have finished.
- A probe observes only the responses it can reach; it cannot see downstream behaviour beyond the response or infer ownership without an exposed signal.
- A loopback development server that forwards to a remote service is detected only when Verdict recognises its proxy configuration. Undetected forwarding can send probe traffic beyond the local machine.
- Chromium ignored tested speculation-rule variants, including subframes, `document.write` and cloned nodes. Policed contexts neutralise the supported paths, but those ignored variants are not patched.
