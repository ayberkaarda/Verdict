# Verdict — Phase Plan

Each phase ends with working, released code on `main`. The product and technical details referenced here (§ numbers) are in [SPEC.md](SPEC.md).

---

## Working agreement

- **Branches.** One branch per phase or work package: `feat/phase-N-<topic>` (or `fix/…`, `docs/…`). Small, focused commits with plain, imperative messages.
- **Pull requests.** Every phase lands through a pull request. The PR description contains the phase report (below). A PR is merged only when CI is green.
- **Gates.** `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` pass locally and in CI (Windows + Ubuntu matrix, from Phase 0 on). From Phase 1 on, `pnpm eval:smoke` runs in CI as well.
- **Scope.** Work outside the current phase is not done "to be ready". Ideas go into the report under *Suggestions*.
- **Decisions.** Engineering decisions (worker counts, library choices within the stack) are made and justified in the report. Architectural decisions get an ADR in [adr/](adr/). Questions about product behaviour are asked, not guessed.
- **Status.** [STATUS.md](STATUS.md) is updated at the end of every phase: current phase, open PR, last CI result, next step.
- **Repository hygiene.** Existing files are not deleted without need. Inspect before changing.

### Phase report (PR description)

```
## Phase N report
- Completed:
- Changed areas:
- Commands run and results:            (real output, not "passed")
- Speed metrics:                       (from Phase 1 on)
- Decisions taken (and why):
- Open questions:
- Suggestions (not implemented):
```

### Definition of done (every phase)

1. Acceptance criteria of the phase are met and demonstrated with command output.
2. Gates are green locally and in CI.
3. New behaviour has unit tests. Policies, scorer, parsers and the critic have tests that fail when the logic is reverted.
4. SPEC.md is updated if the implementation deliberately differs from it.
5. STATUS.md is updated.

---

## Phase 0 — Skeleton

**Scope**
- pnpm workspace: `apps/desktop` (Tauri v2: `src/` renderer with Vite + React 18 + TS strict + Tailwind v4, `src-tauri/` Rust shell), `packages/shared`, `packages/core`, `packages/cli` (§4.1, [ADR-0005](adr/0005-tauri-shell-node-sidecar.md)).
- Engine contract in `packages/shared` (`defineMethod`: params and result as Zod schemas, plus the method's exposure: `renderer`, `internal` or `shell-local`, §4.3) with one `ping` method that proves end-to-end type safety (request and response validated with Zod at runtime in the engine).
- `packages/cli`: `--version` and `verdict engine --stdio` (NDJSON JSON-RPC over stdio, `ping`, stdout reserved for the protocol, shutdown on end of stdin).
- Rust shell (§4.3): the single `engine_call` command with window and origin check, the method allowlist generated at build time from the `packages/shared` contract (CI fails if it is stale), the size caps, the JSON-RPC envelope with per-instance ids and reply correlation, event forwarding to `engine://event`; one capability file (`allow-engine-call`, event listen/unlisten, `main` window only, no remote URLs); production CSP; navigation and new-window denial; `shell.pickFolder` through the dialog plugin on the Rust side, with its params validated in Rust.
- Sidecar supervision (§4.5): start, restart with back-off, `engine.shutdown` on close; Windows kill-on-close Job Object (unnamed, non-inheritable handle held only by the shell, explicit handle-inheritance list, suspended start); Linux own process group and `PR_SET_PDEATHSIG` with the parent-PID recheck, killing only that group. In development the shell starts the sidecar with the host Node and the workspace build.
- Drizzle schema (§6), first migration, `DatabaseService` (WAL, foreign keys ON) inside `packages/core`, on `better-sqlite3`.
- Verification of [ADR-0002](adr/0002-sqlite-driver-abi.md) (`better-sqlite3` + `drizzle-orm/better-sqlite3`), with pinned Node, drizzle and driver versions.
- `SecretStore` in core with `@napi-rs/keyring`, with the Secret Service backend selected explicitly on Linux and the session-only fallback, and a unit test against an in-memory backend.
- Shared domain enums and row mappers for the §6 schema, with round-trip tests.
- ESLint flat config: strict TS, `no-explicit-any`, `import/no-cycle`, no `@tauri-apps/*` in core/shared, no `@verdict/core` or Node built-ins or globals in the renderer. Vitest. Prettier. Rust: `rustfmt`, `cargo clippy -- -D warnings`.
- Root scripts: `typecheck`, `lint`, `test`, `build` (the desktop build includes `cargo build`; `test` includes `cargo test`).
- GitHub Actions CI: Windows + Ubuntu, Node LTS, pnpm cache, stable Rust toolchain with a cargo cache, on Ubuntu the WebKitGTK 4.1 development packages (`libwebkit2gtk-4.1-dev` and the other Tauri prerequisites); all four gates plus `cargo clippy -- -D warnings` and `cargo test`. Desktop tests create the window hidden: under Xvfb (`xvfb-run`) on Ubuntu, and with the window hidden on the hosted Windows runner.

**Acceptance**
- `pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build` plus `cargo clippy -- -D warnings` and `cargo test` succeed on a clean clone, on Windows and Ubuntu, in CI.
- The `ping` round trip works end to end: renderer → `engine_call` → Rust shell → sidecar → core → back, shown in the app (verified by a test with a hidden window: on Windows through WebView2 CDP, on Ubuntu under Xvfb; no visible window is needed in CI).
- Rust tests: a method outside the allowlist is rejected without reaching the sidecar; adding an `internal` method to the contract leaves the generated allowlist unchanged; a request over 1 MiB is rejected before it is forwarded; a sidecar line over 8 MiB is discarded without being buffered whole and fails every outstanding call; with several calls outstanding, replies are matched by `id`, and an uncorrelatable frame or a sidecar exit rejects all of them; invalid `shell.pickFolder` params are rejected in Rust; a job-assignment failure terminates the suspended child; a call whose webview is not `main` or whose URL is not the app's origin is rejected; the resolved capability set is exactly the one in §4.3.
- Windows Job Object test: a test sidecar (a fixture script started in place of the engine) starts a child that starts a grandchild; the shell process is killed; the sidecar, the child and the grandchild are all gone. Linux: the same fixture with the child and grandchild in the sidecar's process group; after the sidecar is killed, the group is gone, and an unrelated child of the shell survives the engine restart; after the shell is killed, the sidecar is gone (`PR_SET_PDEATHSIG`). Survivors outside the group are a documented limit (§4.5), not a test failure.
- On Ubuntu CI with the Secret Service absent and kernel keyutils available, `SecretStore` reports session-only storage and writes nothing to keyutils.
- A sidecar crash is detected, reported as `engine://status` and followed by a restart; the next `ping` succeeds.
- The CLI (`pnpm --filter @verdict/cli start -- --version`) and the desktop sidecar both open the same database file and read the migrated schema.
- ADR-0002 is accepted with the measured numbers (install and load on Windows and Ubuntu, migration, 10 000 batched inserts and a paginated read).

---

## Phase 1 — Discover, launch, crawl (no LLM)

**Scope**
- `ProjectAnalyzer` (deterministic part of §3.2), `ProjectFingerprint`, analysis cache.
- Workspace trust (§4.8): trust prompt in the desktop app, `--trust-workspace` in the CLI, `workspace_trust` table; managed launch refused for untrusted folders.
- `WorkspaceDetector` + `LaunchPlanner`: single-app and multi-service launch plans (§4.6). Launch plans are persisted and editable.
- `RouteExtractor`: Next.js, React Router, Express, Fastify, NestJS. Unknown frameworks return `unknown` without throwing.
- `PathPolicy` with open-then-verify reads (§4.4).
- `AppLauncher` through `CommandPolicy`: package manager resolved outside the workspace, Windows `.cmd` serialisation (§4.5), `ProcessTracker` supervision and teardown (§4.5, [ADR-0004](adr/0004-process-supervision.md)), port detection on owned PIDs, health check, identified or confirmed reuse of running servers (§3.4), 60 s timeout, per-service ring buffers.
- **Attach mode** (§4.6) with loopback enforcement.
- `OriginSet`, `NetworkPolicy` (service workers blocked, WebSockets routed) and `SafeHttpClient` (§4.4).
- `Redactor` (§11.1), applied to every Phase 1 sink before persistence and event emission: `run_events`, NDJSON, ring buffers, evidence files, ARIA snapshots, logs; password masking in screenshots.
- `BrowserPool`, `Crawler`, axe, `VitalsCollector` (§9.3).
- Smoke `TestSpec` generation + `SpecRunner` subset (§5.2): `goto`, `expect_document_status`, `expect_no_page_errors`, `expect_no_console_errors`, `expect_no_server_errors`, `expect_response`, with listeners installed before navigation; URL pattern matcher (§5.1).
- `RunOrchestrator`: `IDLE → DISCOVERING → STARTING_APP → CRAWLING → RUNNING(smoke) → REPORTING → DONE`, budgets, cancel, partial reports (including the startup diagnostic report, §3.1).
- `Scorer` (§7) with the n/a rules, the p0 cap and weight re-normalisation.
- CLI: `verdict run <path|--attach url> --mode quick --json` (NDJSON `RunEvent` stream, final summary).
- Desktop: Dashboard, RunView (live log, service status, page list, smoke results, score), minimal History.
- **Fixtures and evaluation harness v0:** `fixtures/next-app` and `fixtures/vite-express` (frontend + API as two services), each with a `bugs.json` manifest of seeded defects (for example a page that throws, a 500 endpoint called by a page, a broken link, an axe violation). The Express service is written in TypeScript and built with source maps, and its 500 handler logs the thrown exception with its stack to stderr (needed for §8.3 in Phase 3). `eval/` runs Verdict against the fixtures and writes `eval/results/<date>.json` with: detected vs. seeded defects, false positives, run time, phase times. `pnpm eval:smoke` (LLM-free) runs in CI.

**Acceptance**
- On both fixtures, `verdict run` produces the page list, smoke results and a score in **≤ 90 s** (warm install), without an LLM. The first diagnostic event arrives in **≤ 30 s** on the warm fixture (§3.1).
- The seeded 500 endpoint is reported by `expect_no_server_errors` as an HTTP error response (not as a transport failure), and the throwing page by `expect_no_page_errors` (not as a console error).
- Cancel on Windows and Linux stops the run in **≤ 2 s**. A test fixture spawns a child that spawns a grandchild listening on a port, waits at least 1 s so the 500 ms sampler observes the grandchild, and then exits, so the grandchild is re-parented (a descendant that detaches within one sampling interval is a documented limit, ADR-0004); after cancel, the grandchild's PID (checked with its start time) is gone and its port is free. A second test asserts that an attached or reused service survives cancel.
- The Vite + Express fixture is launched as two services from the detected launch plan.
- Managed launch of an untrusted folder is refused; attach mode on the same folder works.
- Attach mode against an already running fixture works. A non-loopback URL is refused without the explicit setting. An unidentified listener on the expected port is not reused without confirmation.
- Unit tests:
  - `PathPolicy`: traversal, symlink and junction escapes, a link swapped between check and open (refused), case-only differences resolved through `realpath`.
  - `CommandPolicy` and Windows command-line assembly: every case listed in §4.5 (paths with spaces and metacharacters, option-like and metacharacter script names, a shadowing workspace shim).
  - `NetworkPolicy` / `OriginSet`: `goto` paths `//evil.test/x` and `/\evil.test` rejected; `0.0.0.0` normalised; a request to another local port blocked; a browser redirect from an `OriginSet` origin to a foreign origin blocked at the redirect hop; in a context with `storageState`, an allowlisted resource on the app's host but another port fetched without cookies; a WebSocket to a foreign origin closed; a service-worker context blocked.
  - `SafeHttpClient`: redirect to a foreign origin refused, a `*.localhost` name resolving to a non-loopback address refused, size and time caps.
  - URL pattern matcher (§5.1) including the worst-case timing test.
  - `ProcessTracker`: a recorded PID whose start time no longer matches is never signalled.
  - `Redactor`: every pattern and sink, a secret split across two chunks, and a multiline PEM key streamed in small chunks (held until its `END` marker, then masked); a seeded secret never appears in `run_events`, NDJSON output or evidence files.
  - `RouteExtractor` (fixtures), `WorkspaceDetector`, `Scorer` (every case listed in §7), row mappers (§6).
- `pnpm eval:smoke` runs in CI. The report includes detection numbers and speed metrics.

---

## Phase 2 — LLM: plan and generate

**Scope**
- `AIProvider` interface, `OllamaProvider`, `OpenAICompatibleProvider` and `AnthropicProvider` (native Messages API, structured output through a forced tool call with fine-grained tool streaming or the native JSON-schema output mode, streaming, model list from `/v1/models`): chat, streaming, structured output from `z.toJSONSchema()` with the complete payloads in §3.5, `keep_alive` warm-up for Ollama profiles only, abort, missing-`usage` handling, the per-profile and per-model capability table with its fallback, and non-overlapped generation where no mode streams incrementally. A shared contract test suite runs against a recorded HTTP mock for all three adapters.
- Provider profiles (§3.5): the built-in profiles, custom profiles, a profile and model per role (`planner`, `analyzer`).
- API keys in the OS keyring through `SecretStore`, never persisted elsewhere, added to the redactor's dynamic set, each binding tied to its canonical origin and cleared when the profile's origin changes; CLI reads them from the keyring or the profile's environment variable (§3.5, §11.1).
- Provider endpoint through `SafeHttpClient`: local profiles loopback-only, cloud profiles `https:` only and behind the cloud provider consent bound to their origin for every request, Ollama cloud-backed models classified cloud, custom loopback profiles labelled user-trusted endpoints, "Cloud model" badge (§3.5, §4.8); `--allow-cloud-provider <origin>` in the CLI.
- `LlmCallBudget` (§3.2): one counter per run, debited before every inference request including calibration and retries.
- `Calibrator`: tokens/s measurement during warm-up with the units in §3.5, cached per provider, model and machine; calibrated `maxTests` (§3.5).
- `PromptRegistry`: versioned `planner.system.md`, `planner.user.md`, `generator.*`; the prompt hash goes to `ai_runs`.
- `Planner` (analysis + crawl inventory → `TestPlan`), streaming `SpecGenerator` with `StreamingJsonParser` and mid-stream failure handling (§3.5), `SpecValidator` (Zod, route existence check, duplicate elimination by slug, normalised steps and title similarity).
- Redaction extended to LLM payloads, `ai_runs` and streamed `llm_token` output (§11.1).
- `AuthBootstrap`: if credentials exist, run the login spec first and share `storageState` (used only on `OriginSet` origins). Credentials stored through `SecretStore`; session-only when no keyring is available (§10).
- Orchestrator: `PLANNING → GENERATING → RUNNING` with the overlaps in §4.7.
- Settings page (§10): provider profiles, API key entry with the subscription note, per-role profile and model pickers, cloud consents, connection test, recalibrate.
- **Structured-output probe** (`pnpm probe:providers`, run manually and before each release, not in CI): sends the real Zod-generated planner and generator schemas to pinned versions of LM Studio, llama.cpp `llama-server` and vLLM, and records per server whether `json_schema` is accepted, whether output validates, and whether `usage` is reported in streams. Versions and results go into the phase report.

**Acceptance**
- Quick mode on the fixtures: **≤ 5 min** on the reference machine (its specs and measured tokens/s go into the report) and **≤ 6 LLM calls** as counted by `LlmCallBudget`, including calibration and retries.
- Calibration accuracy: on a pinned model and the reference machine, 5 repeated Quick runs per fixture; the median absolute error between the calibrated estimate and the number of **generated** specs is **≤ 25 %**, and no single run is off by more than 50 %. Generated, accepted and executed counts are all reported.
- Unit tests: Ollama throughput from `eval_count * 1e9 / eval_duration` with a zero-duration guard; estimates below 5; a call that cannot be debited is not sent; a calibration run leaves one fewer analysis slot.
- Contract tests: the exact request body of each provider adapter (including `json_schema.name` and `json_schema.schema`), a stream without `usage`, a stream that fails after two validated specs (both keep running, no duplicates after the debited retry), a global-deadline abort (queued specs cancelled, accepted specs recorded as `skipped`), and a slow but healthy stream that outlives the 10 s `SafeHttpClient` default (not cut off; the idle timeout fires only when bytes stop).
- The first generated spec starts running before generation has finished (visible in the event log).
- With the provider unreachable, the user gets a clear error and the option to continue LLM-free (Phase 1 behaviour); the CLI falls back automatically with a warning.
- A cloud profile is refused without consent for its exact origin (and asked again after its base URL changes to another origin), a plain `http:` non-loopback base URL is refused, and a provider redirect to another origin is refused. Before consent, model listing, connection test and calibration send **no** request to the cloud origin (asserted on the recorded HTTP mock). After a profile's origin changes, its old key is not sent to the new origin, not even for model listing. An Ollama model named with a `-cloud` suffix requires consent and shows the badge.
- `AnthropicProvider` contract tests: the exact request body (forced tool call with the Zod-generated `input_schema` and fine-grained tool streaming), streamed `input_json_delta` fragments feeding the incremental parser with the first spec emitted while later specs are still arriving, `usage.output_tokens` from `message_delta` for calibration, and model-list pagination.
- Groq contract test: the generation request uses streaming JSON mode with the schema in the system prompt (never streaming plus strict `json_schema`), and the output is validated with Zod. LM Studio, llama.cpp and vLLM profiles send no `keep_alive` request.
- A mixed run (planner on a local profile, analyzer on a mocked cloud profile) records both profiles in `ai_runs` and shows the "Cloud model" badge.
- A test asserts that a seeded secret in a fixture never appears in a recorded provider request or in emitted `llm_token` events, and that a seeded API key appears only in the auth header of requests to its own origin, never in the DB, logs, `run_events`, `ai_runs` or engine responses to the renderer.

---

## Phase 3 — Failure analysis and regression memory

**Scope**
- `FailureGrouper`, `KnownFailureCatalog` with the initial rule set (§8.2), `StackMapper` (§8.3), `FailureAnalyzer` with the new `FindingSchema` (§8.4), `FindingCritic` (§8.5).
- TestDetail page with the bundle UI (§8.6) and evidence tabs.
- `test_specs` kept/retired lifecycle with immutable `spec_revisions` and `locator_fingerprints` recorded per passing result (§6); kept specs run first; History diff between two runs.
- Flaky retry (§9.1) and fingerprint-based self-heal with approval (§9.2).
- Evaluation harness v1: detection rate, catalog vs. LLM share, critic outcomes and patch `applies` rate, per seeded bug.

**Acceptance**
- The seeded 500 endpoint in the Vite + Express fixture (whose handler logs the exception with its stack to stderr, built with source maps) yields a finding whose stored observation `{ file, line, column }` points at the throwing line in the TypeScript source, through the correlated stderr stack and `--enable-source-maps`, not from an LLM guess. A second seeded 500 that logs nothing yields a finding with location `unknown`.
- A seeded `ECONNREFUSED` (backend stopped) is diagnosed by the catalog with **zero** `analyze_failure` calls.
- Every LLM finding in the eval run has at least one observation citing valid evidence, or its confidence is capped (test-covered).
- Critic unit tests: a patch whose header path differs from the verified file, a patch creating or deleting a file, and a multi-file patch where one file does not apply (`does_not_apply`, per-file result recorded).
- Second run: kept specs run first; the History diff shows "fixed" and "new failure" correctly after a seeded fix and a seeded regression.
- A flaky fixture test is reported as `flaky`, not failed, with a `runner` finding that round-trips through persistence and JSON export.
- Self-heal: the fixture's button keeps its `data-testid` while its label is renamed; the kept spec is reported as "passed with heal (pending approval)". A second variant removes the test id as well and adds a look-alike button; it is reported as failed with "locator update needed", not healed.
- History after a heal: after the heal is approved, the earlier run still shows the spec revision it executed, and the next run references the new revision.

---

## Phase 4 — Standard mode, export, OpenAPI, visual regression, MCP

**Scope**
- `ADAPTING` state: at most N new specs per round based on analysis results (budget, duplicate check, relevance).
- `SpecExporter` → `.spec.ts`.
- `OpenApiLocator` + `OpenApiSpecFactory` (§9.4) with external `$ref` resolution off, parsing limits and the approved operation set for attached services; a fixture with an OpenAPI document.
- Visual regression (§9.5) with baseline approval in TestDetail; approved baselines stored outside run folders.
- CLI exit codes: `0` clean, `1` failing p0, `2` run error. `--fail-on p0|p1`.
- MCP server `verdict mcp` (stdio) over the same engine, with tools `run_verdict`, `get_findings` and `get_failure_bundle`; inputs validated with Zod. Grants and approvals as in §4.8: roots and origins only from server configuration or client roots, lookups scoped to grants, host-mediated approval for managed launch and probes, fail closed.

**Acceptance**
- Standard mode on the fixtures completes within its budget and adds adaptive specs that are not duplicates.
- An exported `.spec.ts` runs with plain `npx playwright test` against the fixture.
- OpenAPI GET endpoints of the fixture are covered; a seeded schema mismatch is reported. A document with an external `$ref` (file outside the workspace, and a URL) is parsed without fetching either; a `servers` entry pointing at another origin is ignored. Against an attached fixture, the document is fetched from its well-known path but no operation is called before the operation set is approved. A kept `api_get` spec is skipped when its operation's approval is withdrawn, and when the next run's `OriginSet` no longer contains its origin.
- A seeded CSS change is reported as a `visual` finding owned by the page, with its diff image; an approved baseline silences it on the next run, and still does after the approving run is deleted. The finding round-trips through persistence and JSON export.
- An MCP client session (scripted test over stdio) can start an attach run on a granted origin and read its failure bundle.
- MCP denial tests: a `projectPath` outside the configured roots is refused; a bundle ID from a project outside the grants returns "not found"; an attach run on a granted origin whose project folder is outside the granted roots returns no source excerpts, file locations or patches; a managed launch without an approval channel is refused.

---

## Phase 5 — Scanner (Standard and Deep)

**Scope**
- Deterministic SAST: hardcoded secrets (regex + entropy), `eval` / `new Function`, SQL string concatenation, `child_process` with non-literal input, `dangerouslySetInnerHTML` with a non-literal value, CORS `*` with credentials, missing security headers (from crawl responses).
- Dependency audit as an **opt-in network operation** (§11.3): the fixed `CommandPolicy` command `<pm> audit --json` in a trusted workspace, after consent that names the registry host and the payload; output parsing. Without consent it is reported as "not run".
- Each finding with `confidence < 0.8` gets LLM verification with ±30 lines of context while the run's call counter allows (§3.2); unverified findings are reported with their original confidence and do not count toward the security sub-score. Deterministic findings are reported directly.
- Security sub-score becomes active with the formula in §7.

**Acceptance**
- Each seeded vulnerability in a dedicated fixture is detected; a list of known-safe look-alikes produces no findings (false positive test).
- The health score switches to the four-weight formula, locked by the §7 tests (including security n/a when the scanner did not complete).
- No audit command runs and no registry request is made without consent (asserted with a test that records spawned commands), including after the project's configured registry origin changes since consent was given.
- Scanner findings persist `rule_id` and canonical `target` (§6); a reloaded run reproduces the same security sub-score.

---

## Phase 6 — Deep mode: active security probes (localhost only)

**Scope**
- Probes refuse to run unless the target is loopback **and** in the run's `OriginSet` (enforced by `NetworkPolicy`, `SafeHttpClient` and by the probe runner itself). Loopback alone is not enough: another local service on a different port is never probed.
- Probes against an attached or reused service need a separate per-run probe authorisation naming the origin (§4.6); in MCP this goes through host-mediated approval (§4.8).
- Probes: auth bypass (protected route after logout), IDOR (id manipulation), reflected XSS marker, open redirect, missing rate limit (20 login attempts), verbose errors (stack trace in the body).

**Acceptance**
- Each probe detects its seeded counterpart in a vulnerable fixture and stays silent on a hardened twin.
- A test proves that no probe request is sent to a non-loopback host, nor to a loopback origin outside the run's `OriginSet` (a second local server on another port receives nothing), nor to an attached service without probe authorisation.

---

## Phase 7 — Verdict's own E2E, packaging, demo

**Scope**
- End-to-end tests of the desktop app with hidden windows ([ADR-0005](adr/0005-tauri-shell-node-sidecar.md)): on Windows, an E2E build that starts WebView2 with a remote-debugging port, driven by Playwright through `chromium.connectOverCDP`; on Ubuntu, `tauri-driver` (WebDriver) under Xvfb. Scenarios are written once against a small page-driver interface with these two back ends.
- Packaging with the Tauri bundler for Windows (NSIS) and Linux (AppImage), built in CI and attached to a draft release. The pinned official Node binary is staged with the target-triple suffix and bundled as `externalBin`; the CLI entry point with core and its production `node_modules` (installed for that Node version) as resources. The packaged supervisor launches `<bundled-node> <absolute-cli-entry> engine --stdio`, and a packaged attach run works on a host without `verdict` on `PATH` (§4.5).
- A release-build check: the packaged app passes no debugging flag and does not open a WebView2 debugging port even when `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` requests one. Administrator-set WebView2 registry policy is outside the app's control and documented as such (§4.3).
- First-run provisioning (§1.1): host prerequisite check (Node and package manager found outside any project, with a clear message and attach-only fallback when missing) and download of the matching Playwright Chromium into the app data directory with progress.
- README: demo recording, host prerequisites, and the latest evaluation numbers from `eval/results`.

**Acceptance**
- In a clean Windows VM (fresh snapshot: no development toolchain, no Playwright browser cache, no `PLAYWRIGHT_BROWSERS_PATH`) with only Node LTS, the package manager of the fixture and Ollama (or an OpenAI-compatible server) installed: install the packaged app → browser download with progress → trust and pick a fixture → Quick run → report. The run is recorded in the phase report with the VM image and installed versions.
- In the same VM without Node, managed launch is refused with the prerequisite message and an attach run against a fixture started separately succeeds.
- E2E suite green in CI on Windows and Ubuntu.

---

## Global acceptance criteria

- Quick mode: **≤ 5 min**, **≤ 6 LLM calls** (every inference request, including calibration and retries), first diagnostic event **≤ 30 s** on a warm fixture (§3.1), cancel **≤ 2 s** for every process Verdict started and every descendant it observed (§4.5).
- Nothing is installed or launched from an untrusted workspace (§4.8). Verdict's own requests stay within the destinations permitted for each caller, asserted per caller: browser and app-facing HTTP within the run's `OriginSet` plus the network allowlist (§4.4), LLM calls to the provider endpoint (§3.5), the browser download and the consented audit registry only as listed in §11.3.
- No seeded secret reaches the database, evidence files, NDJSON output or a provider request unredacted (§11.1).
- Nothing produced by the LLM is `eval`ed, spawned or used as a path or URL without a policy; policy tests prove it.
- No `require`, `process` or `fs` in the renderer (ESLint), and no Tauri capability beyond `engine_call` and event listening (§4.3). No `@tauri-apps/*` import in `packages/core` or `packages/shared`.
- Local-first: no request of any kind reaches a cloud provider without consent for its exact origin, and API keys exist only in the OS keyring (or the session) and in requests to the origin they are bound to (§3.5, §4.8, §11.1).
- Typecheck, lint, test and build are green at the end of every phase, locally and in CI.
- Every LLM call is traceable in `ai_runs`.
- When the deadline expires, a partial report is produced, never an empty result.
