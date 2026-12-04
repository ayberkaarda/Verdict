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
- pnpm workspace: `apps/desktop` (electron-vite + React 18 + TS strict + Tailwind v4), `packages/shared`, `packages/core`, `packages/cli` (§4.1).
- `packages/shared/src/ipc-contract.ts`, preload bridge and one `ping` channel that proves end-to-end type safety (request and response validated with Zod at runtime).
- Drizzle schema (§6), first migration, `DatabaseService` (WAL, foreign keys ON) inside `packages/core`.
- Spike and decision for [ADR-0002](adr/0002-sqlite-driver-abi.md) (SQLite driver usable from both Electron and plain Node), with pinned Node, Electron, drizzle and driver versions.
- IPC handler wrapper with sender-frame validation, navigation and `window.open` denial, the packaged renderer served from the privileged `app://verdict` scheme, and the production CSP (§4.3).
- Shared domain enums and row mappers for the §6 schema, with round-trip tests.
- ESLint flat config: strict TS, `no-explicit-any`, `import/no-cycle`, no `electron` in core/shared, no Node globals in the renderer. Vitest. Prettier.
- Root scripts: `typecheck`, `lint`, `test`, `build`.
- GitHub Actions CI: Windows + Ubuntu, Node LTS, pnpm cache, all four gates. Electron tests run under Xvfb (`xvfb-run`) on Ubuntu; on Windows the hosted runner's interactive desktop session is used. Windows are created with `show: false`.

**Acceptance**
- `pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build` succeeds on a clean clone, on Windows and Ubuntu, in CI.
- The desktop app starts in development and the `ping` round trip is shown (verified by a test with a hidden window, under Xvfb on Ubuntu; no visible window is needed in CI).
- A test sends a `ping` from a non-main frame (an `iframe` loaded into the app window) and from a navigated-away window; both are rejected.
- The CLI (`pnpm --filter @verdict/cli start -- --version`) and the desktop main process both open the same database file and read the migrated schema.
- ADR-0002 is accepted with measured numbers from the spike.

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
- `AIProvider` interface, `OllamaProvider` and `OpenAICompatibleProvider`: chat, streaming, structured output from `z.toJSONSchema()` with the complete payloads in §3.5, keep-alive warm-up, abort, missing-`usage` handling, capability fallback. A shared contract test suite runs against a recorded HTTP mock for both providers.
- Provider endpoint through `SafeHttpClient`, loopback by default, "remote provider" consent (§4.8).
- `LlmCallBudget` (§3.2): one counter per run, debited before every inference request including calibration and retries.
- `Calibrator`: tokens/s measurement during warm-up with the units in §3.5, cached per provider, model and machine; calibrated `maxTests` (§3.5).
- `PromptRegistry`: versioned `planner.system.md`, `planner.user.md`, `generator.*`; the prompt hash goes to `ai_runs`.
- `Planner` (analysis + crawl inventory → `TestPlan`), streaming `SpecGenerator` with `StreamingJsonParser` and mid-stream failure handling (§3.5), `SpecValidator` (Zod, route existence check, duplicate elimination by slug, normalised steps and title similarity).
- Redaction extended to LLM payloads, `ai_runs` and streamed `llm_token` output (§11.1).
- `AuthBootstrap`: if credentials exist, run the login spec first and share `storageState` (used only on `OriginSet` origins). Session-only credentials when `safeStorage` has no protected backend (§10).
- Orchestrator: `PLANNING → GENERATING → RUNNING` with the overlaps in §4.7.
- Settings page: provider, base URL, model pickers, connection test, recalibrate.
- **Structured-output probe** (`pnpm probe:providers`, run manually and before each release, not in CI): sends the real Zod-generated planner and generator schemas to pinned versions of LM Studio, llama.cpp `llama-server` and vLLM, and records per server whether `json_schema` is accepted, whether output validates, and whether `usage` is reported in streams. Versions and results go into the phase report.

**Acceptance**
- Quick mode on the fixtures: **≤ 5 min** on the reference machine (its specs and measured tokens/s go into the report) and **≤ 6 LLM calls** as counted by `LlmCallBudget`, including calibration and retries.
- Calibration accuracy: on a pinned model and the reference machine, 5 repeated Quick runs per fixture; the median absolute error between the calibrated estimate and the number of **generated** specs is **≤ 25 %**, and no single run is off by more than 50 %. Generated, accepted and executed counts are all reported.
- Unit tests: Ollama throughput from `eval_count * 1e9 / eval_duration` with a zero-duration guard; estimates below 5; a call that cannot be debited is not sent; a calibration run leaves one fewer analysis slot.
- Contract tests: the exact request body of each provider adapter (including `json_schema.name` and `json_schema.schema`), a stream without `usage`, a stream that fails after two validated specs (both keep running, no duplicates after the debited retry), a global-deadline abort (queued specs cancelled, accepted specs recorded as `skipped`), and a slow but healthy stream that outlives the 10 s `SafeHttpClient` default (not cut off; the idle timeout fires only when bytes stop).
- The first generated spec starts running before generation has finished (visible in the event log).
- With the provider unreachable, the user gets a clear error and the option to continue LLM-free (Phase 1 behaviour); the CLI falls back automatically with a warning.
- A non-loopback base URL is refused without consent, and a provider redirect to another origin is refused.
- A test asserts that a seeded secret in a fixture never appears in a recorded provider request or in emitted `llm_token` events.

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
- End-to-end tests of the desktop app with Playwright's Electron support, with hidden windows: under Xvfb on Ubuntu, and in the runner's interactive desktop session on Windows.
- Packaging with `electron-builder` for Windows (NSIS) and Linux (AppImage), built in CI and attached to a draft release.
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
- No `require`, `process` or `fs` in the renderer (ESLint). No `electron` import in `packages/core` or `packages/shared`.
- Typecheck, lint, test and build are green at the end of every phase, locally and in CI.
- Every LLM call is traceable in `ai_runs`.
- When the deadline expires, a partial report is produced, never an empty result.
