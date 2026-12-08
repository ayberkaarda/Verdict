<div align="center">

# Verdict

**A local-first desktop app that starts your project, explores it in a real browser, runs tests a language model specifies but never writes as code, and explains what is broken and why, within a five-minute budget.**

English | [Türkçe](README.tr.md)

[![CI](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml)
[![CI (windows-latest)](https://img.shields.io/github/check-runs/ayberkaarda/Verdict/main?nameFilter=CI%20%28windows-latest%29&label=CI%20%28windows-latest%29)](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml)
[![CI (ubuntu-latest)](https://img.shields.io/github/check-runs/ayberkaarda/Verdict/main?nameFilter=CI%20%28ubuntu-latest%29&label=CI%20%28ubuntu-latest%29)](https://github.com/ayberkaarda/Verdict/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/design/02-run-view.png" alt="Design mockup of the Verdict run view: phase bar against the five-minute budget, service chips, live log, test table and a provisional health score" width="900">

</div>

> **Pre-release.** Phases 0 to 6 are implemented and Phase 7 is in progress: `verdict run`, `verdict export` and `verdict mcp` work end to end, the desktop app runs, and Windows and Linux installers are built for tagged releases ([Install](#install)). The screenshots below are still design mockups; real screenshots follow. See [Project status](#project-status).

**Worth a look:**

- **The model writes specs, not code.** Tests are `TestSpec` documents in a closed, Zod-validated DSL: a fixed set of step actions, role/label/text/test-id locators only (no CSS or XPath), relative paths, and a small linear-time URL pattern grammar instead of regular expressions. A deterministic runner interprets them; model output is never `eval`ed, spawned or used as a path. See [ADR-0003](docs/adr/0003-testspec-dsl.md) and [SPEC §5](docs/SPEC.md#5-testspec-dsl-the-only-thing-the-llm-produces).
- **Deterministic first, with a hard speed budget.** Quick mode has a five-minute deadline, per-phase sub-budgets and at most six inference requests, counted by one per-run counter that is debited before every call, retries and calibration included. Discovery, route extraction, crawling, smoke tests and a known-failure catalog run without a model, and an expired deadline produces a partial report, never an empty one ([SPEC §3](docs/SPEC.md#3-speed-budget-non-negotiable)).
- **A Tauri shell over a supervised Node sidecar.** The renderer has no Node and exactly one command, `engine_call`, checked for window, origin, method allowlist and size before the Rust shell wraps it in JSON-RPC and forwards it over NDJSON to the engine sidecar. On Windows the sidecar runs in a kill-on-close Job Object, on Linux in its own process group with `PR_SET_PDEATHSIG` ([ADR-0005](docs/adr/0005-tauri-shell-node-sidecar.md), [ADR-0004](docs/adr/0004-process-supervision.md)).
- **A policy layer and an explicit trust model.** `PathPolicy`, `CommandPolicy`, `NetworkPolicy`, `OriginSet` and `SafeHttpClient` govern everything Verdict itself reads, spawns and connects to. Installing or launching a project needs a trusted folder; untrusted folders can still be tested in attach mode. Verdict states plainly that it does not sandbox your own app ([SPEC §4.4](docs/SPEC.md#44-policy-layer-the-agents-own-safety), [§4.8](docs/SPEC.md#48-trust-model)).
- **Cloud models only with consent, always redacted.** The default model runs locally. A cloud provider receives no request of any kind, not even a model listing, before a consent bound to its exact origin; API keys live only in the OS keyring and are sent only to the origin they were entered for. Every payload, event and log line passes a redactor first, which the documentation calls defence in depth, not a guarantee ([SPEC §4.8](docs/SPEC.md#48-trust-model), [§11.1](docs/SPEC.md#111-redaction)).
- **Evidence-backed findings, checked by a deterministic critic.** Every observation in a model's finding must cite evidence present in the failure bundle; files are verified through `PathPolicy`, a suggested patch is applied in memory against the verified files, and confidence is cut when checks fail, all without another model call ([SPEC §8.4](docs/SPEC.md#84-llm-finding-schema), [§8.5](docs/SPEC.md#85-findingcritic-deterministic-verification)).

## Demo

<img src="docs/images/demo/quick-run.webp" alt="Recording of a Quick run in the Verdict desktop app against a fixture with seeded defects: the run starts, phases, tests and findings stream in, and the report opens" width="900">

The recording is produced headlessly by Verdict's own end-to-end suite against one of the [fixtures](fixtures/README.md), so it shows the real app, not a mockup.

## Install

Installers are built by the `Release` workflow when a version tag `vX.Y.Z` is pushed and are attached to a **draft** release; once the draft is published they appear on the [Releases page](https://github.com/ayberkaarda/Verdict/releases). Pull requests build the same bundles as workflow artifacts only. Both packages install for the current user: no administrator rights are needed.

**Windows 10 or 11 (x64), NSIS installer.** Download `Verdict_<version>_x64-setup.exe` and run it. It installs per user under `%LOCALAPPDATA%`, with a Start menu entry and an uninstaller, and fetches the Microsoft WebView2 runtime if it is missing (Windows 11 already has it). The installer is **not code-signed** yet, so Microsoft Defender SmartScreen may show "Windows protected your PC": choose **More info**, then **Run anyway**. Do this only for a file downloaded from this repository's Releases page.

**Linux (x64), AppImage.** Download `Verdict_<version>_amd64.AppImage`, make it executable (`chmod +x Verdict_*.AppImage`) and run it. The baseline is Ubuntu 22.04 or later (the AppImage is built on 22.04); the app uses WebKitGTK 4.1. Nothing is installed system-wide.

### Host prerequisites

- **Nothing for the app itself.** The engine runs on a Node runtime bundled with the app, so attach mode works on a computer without Node.js.
- **Managed launch** (Verdict starts your project) needs Node.js LTS and the project's package manager (`npm`, `pnpm`, `yarn` or `bun`) on `PATH`, installed outside the project folder. A project-local `node_modules/.bin` and the Node bundled with Verdict are never used. Without Node.js, a managed run is refused with a message that names what is missing and how to install it, and attach mode stays available: start your app yourself and give Verdict its local URL.
- **Browser, first run.** The app does not ship a browser. On first run it offers to download the browser that matches its pinned Playwright version, Playwright's Chromium headless shell (about 300 MB on disk once unpacked), into its app data folder: `%APPDATA%\dev.verdict.desktop\browsers` on Windows, `~/.local/share/dev.verdict.desktop/browsers` on Linux. The download starts only when you click **Download Chromium**, shows progress, can be cancelled and retried, and nothing partial is ever used. If `PLAYWRIGHT_BROWSERS_PATH` is set, Verdict uses the browser found there as is and never downloads into it. This download is the only time Verdict contacts Playwright's browser CDN ([SPEC §1.2](docs/SPEC.md#12-first-run-provisioning), [§11.3](docs/SPEC.md#113-outbound-connections)).
- **Language model, optional.** A local server (Ollama, or an OpenAI-compatible server such as LM Studio, llama.cpp or vLLM) or, after consent, a cloud provider with your own API key. Without one, Verdict runs its deterministic, LLM-free pipeline.

## Features

Phases 0 to 6 are implemented; Phase 7 (installers, first-run provisioning, Verdict's own end-to-end tests and the demo) is in progress, see the [roadmap](#project-status).

- **Managed launch and attach mode.** Verdict detects JavaScript and TypeScript projects (`npm`, `pnpm`, `yarn`, `bun`, including multi-service workspaces), shows the launch plan and starts every service. Any app already running on a local URL, whatever its stack, can be tested in attach mode.
- **Deterministic discovery.** Framework, package manager and dev command detection, route extraction (Next.js, React Router, Express, Fastify, NestJS, Vue Router), a same-origin crawler with page errors, console errors, HTTP errors, axe results and Web Vitals, and one smoke test per discovered page.
- **Planned and generated tests.** A planner and a streamed spec generator; each spec is validated and queued as soon as it closes in the stream, so tests run while generation continues.
- **Failure bundles.** The failing step with its neighbours, screenshot, ARIA snapshot, console and network evidence, stack traces mapped to `file:line:column` through source maps, a root-cause hypothesis and a mechanically checked suggested patch.
- **Regression memory.** Specs that passed are kept and run first next time; History compares two runs (fixed, new failure, still failing, newly flaky). Flaky retry and fingerprint-based self-heal, applied only after approval.
- **Health score.** Functional, stability and accessibility sub-scores and, in Standard and Deep modes, security, with a p0 cap and `n/a` instead of a fake 100 ([SPEC §7](docs/SPEC.md#7-health-score)).
- **Standard and Deep modes.** Adaptive rounds, OpenAPI GET smoke tests, visual regression, a static security scanner, and active security probes that run only against loopback origins of the run.
- **Security probes, Deep mode.** Six bounded runtime checks for verbose errors, reflected XSS, open redirects, IDOR, sessions after logout and login rate limiting. Probes stay within authorised loopback origins in the run, use per-run consent for attached or reused services, and make the security score partial if coverage is incomplete ([SPEC §9.7](docs/SPEC.md#97-security-probes), [ADR-0008](docs/adr/0008-active-security-probes.md)).
- **Local and cloud model providers.** Ollama and OpenAI-compatible local servers (LM Studio, llama.cpp, vLLM) by default; with your own API key and consent, Anthropic and OpenAI-compatible cloud endpoints such as OpenAI, Google Gemini, Groq, OpenRouter and Mistral. Planner and analyzer roles can use different providers.
- **Standard mode.** Up to two adaptive rounds of eight follow-up tests each, aimed at failures, findings and pages without a functional test, then the same failure analysis.
- **OpenAPI smoke.** GET operations of a discovered OpenAPI document are called and their responses validated against the schema. Attached services need your approval per operation; nothing unapproved is called, redirects are not followed and non-GET methods are never sent.
- **Visual regression.** Kept pages are compared with an approved baseline; a changed page yields a finding with the diff image, and you approve the new look explicitly.
- **Spec export.** `verdict export` turns a run's specs into Playwright `.spec.ts` files you can keep in your own repository.
- **Security scanner.** Deterministic SAST for hardcoded secrets, eval / new Function, SQL string concatenation, child_process with non-literal input, dangerouslySetInnerHTML, CORS `*` with credentials, plus missing security headers on crawled pages; findings below 0.8 confidence are checked by the analyzer model while calls remain, unverified high findings mark the security score as partial; matched secret values are redacted before anything is stored or sent.
- **Dependency audit, opt-in.** Off by default; per project and exact registry origin; the consent names the registry and that the dependency names and versions from the lockfile are sent; runs the fixed `<pm> audit --json` in a trusted workspace with a stripped environment; without consent it is reported as not run and never lowers the score; see [ADR-0007](docs/adr/0007-dependency-audit-consent.md).
- **Three front ends, one engine.** The desktop app, a CLI for pipelines (`verdict run --json`, exit codes) and an MCP server (`verdict mcp`), all running the same `packages/cli` entry point over `@verdict/core`.

## Trust, consent and sharing

- **No in-app accounts; the OS user is the boundary.** Verdict is a single-user desktop tool with no sign-in, roles or teams. Whoever can use your operating-system account can open Verdict and its data, so that account (and disk encryption) is what protects them. Multi-user and server modes are out of scope ([ADR-0009](docs/adr/0009-os-user-is-the-boundary.md)).
- **Trust and consent history.** Every decision is appended to a history: workspace trust granted or revoked, cloud provider consent, dependency audit consent, MCP elicitation approvals and probe authorisations, each with its time, decision and target folder or origin. Entries never contain an API key, a credential, a script body or a prompt. The history is append-only (the database refuses updates and deletes, and deleting a run keeps its entries) and is shown read-only under **Settings › Trust and consent**, newest first and filterable by kind. Decisions made through the CLI and the MCP server are recorded too. It is a record, not a source of authority: grants are still read from their own stores ([SPEC §4.9](docs/SPEC.md#49-trust-and-consent-history)).
- **Report sharing.** **Share** on a run, or on its row in History, writes a new folder `verdict-report-<runId>` with a read-only redacted report for people who do not use Verdict: `report.html`, a self-contained static page with no script and no external resource, and `report.json` with the same data. The first share asks for a destination folder and remembers it. A shared report never contains raw logs, stderr, console output, HTTP exchanges, screenshots, ARIA snapshots or other evidence files, nor local absolute paths, API keys or test credentials. From the command line: `verdict export --latest --share --out <folder>`, where the folder already exists and is given as an absolute path ([SPEC §9.8](docs/SPEC.md#98-report-sharing)).

## Architecture

```mermaid
flowchart LR
    Renderer["Renderer<br/>React in the system webview<br/>(WebView2 / WebKitGTK)"] -->|"engine_call(method, params)"| Shell["Rust shell (Tauri v2)<br/>window + origin check, allowlist,<br/>size caps, JSON-RPC ids"]
    Shell -->|"engine://event, engine://status"| Renderer
    Shell <-->|"JSON-RPC 2.0, NDJSON over stdio"| Sidecar["Engine sidecar<br/>verdict engine --stdio<br/>on the bundled Node"]
    Shell -.->|"Job Object / process group"| Sidecar
    Sidecar --> Core["@verdict/core<br/>orchestrator, services,<br/>policy layer, redactor"]
    Core -->|"PathPolicy, CommandPolicy"| App["Your app's processes<br/>(managed launch)"]
    Core -->|"NetworkPolicy, OriginSet"| Browser["Playwright + Chromium"]
    Browser --> App
    Core -->|"SafeHttpClient"| LLM["LLM provider<br/>local by default,<br/>cloud after consent"]
    Core --> DB[("SQLite<br/>better-sqlite3 + Drizzle")]
```

How a Quick run is designed to flow:

1. The renderer sends `{ method, params }` through `engine_call`. The Rust shell checks the caller window and origin, the generated method allowlist and the 1 MiB cap, builds the JSON-RPC request with its own `id`, and writes it to the sidecar's stdin; the engine validates the params with Zod.
2. The engine reads the project only through `PathPolicy`, computes a fingerprint and reuses the cached analysis when nothing changed. A trusted folder is launched through `CommandPolicy`; an untrusted one can only be attached to by URL.
3. The verified service origins become the run's `OriginSet`. The crawler and smoke tests run in parallel browser contexts while services report their status, which is how the first diagnostic result is meant to appear within 30 seconds on a warm project.
4. One planning call and one streamed generation call produce `TestSpec` documents; each is validated and handed to the runner as soon as it is complete.
5. Failures are grouped; the known-failure catalog explains what it can without a model, stack traces are mapped to source, and remaining groups get one analysis call each while the run's call counter allows. The critic checks every finding.
6. Events flow back as `run.event` notifications, redacted before they are stored or emitted, and the shell re-emits them to the renderer as `engine://event`. Everything is written to SQLite, and cancel stops every process Verdict started within 2 seconds.

The process diagram, shell security, policy layer, process handling and trust model are described in [docs/SPEC.md §4](docs/SPEC.md#4-architecture); the decisions behind them are in [docs/adr/](docs/adr/).

## Design preview

These are design mockups of the interface; real screenshots of the app will follow and replace them. The design system behind them is in [docs/DESIGN.md](docs/DESIGN.md).

### Dashboard

Project card with trust state, mode cards with the calibrated test estimate, and model status per role.

![Dashboard mockup](docs/images/design/01-dashboard.png)

### Run view

Elapsed time against the budget, a phase bar, service chips, the live log, the test table and the health panel.

![Run view mockup](docs/images/design/02-run-view.png)

### Failure bundle

Screenshot, step timeline and tabs for observations, hypothesis, recommendation, patch and evidence.

![Failure bundle mockup](docs/images/design/03-test-detail.png)

### History

Two runs compared: score delta, new failures, fixed, still failing and newly flaky.

![History mockup](docs/images/design/04-history.png)

### Settings: providers

Planner and analyzer roles, local and cloud profiles, the masked API key kept in the OS keyring, and consent status.

![Provider settings mockup](docs/images/design/05-settings-providers.png)

### Workspace trust

The canonical folder path, the statement that Verdict does not sandbox the project, and the launch plan with resolved commands.

![Workspace trust dialog mockup](docs/images/design/06-workspace-trust.png)

### Cloud consent

The provider origin, what leaves the machine, the redaction caveat and the persistent "Cloud model" badge.

![Cloud consent dialog mockup](docs/images/design/07-cloud-consent.png)

### Standard mode

The mode picker with adaptive rounds, and the Adapt segments of the phase bar.

![Standard mode mockup](docs/images/design/p4-standard-mode.png)

### OpenAPI approval

The checklist of GET operations of an attached service; parameterless operations are pre-checked.

![OpenAPI approval dialog mockup](docs/images/design/p4-openapi-approval.png)

### Visual baseline

The approved baseline next to the changed page, with the share of changed pixels.

![Visual baseline mockup](docs/images/design/p4-visual-baseline.png)

### Security findings

Deterministic scanner findings show their evidence, confidence and verification state.

![Security findings mockup](docs/images/design/p5-security-findings.png)

### Dependency audit consent

The consent dialog names the registry origin and the lockfile data sent for the audit.

![Dependency audit consent mockup](docs/images/design/p5-dependency-audit-consent.png)

### Security sub-score

The health panel shows the security sub-score and marks it partial when high findings remain unverified.

![Security sub-score mockup](docs/images/design/p5-health-panel.png)

### Deep dashboard and probe note

Deep mode explains which local targets can be probed and when authorisation is needed.

![Deep dashboard mockup](docs/images/design/p6-dashboard-deep.png)

### Probe authorisation

The native confirmation names the loopback origin, allowed methods, request limits and this-run scope.

![Probe authorisation dialog](docs/images/design/p6-probe-authorisation.png)

### Run probes

The run view shows the PROBING phase, findings and per-check progress summary.

![Run probes view](docs/images/design/p6-run-probes.png)

### Health with probes

The health panel reports probe coverage and marks an incomplete security result partial.

![Health panel with probes](docs/images/design/p6-health-probes.png)

## Tech stack

| Component | Path | Stack |
|---|---|---|
| desktop | [`apps/desktop`](apps/desktop) | Tauri 2.13 (Rust, stable toolchain) with the dialog plugin; renderer in React 18.3, TypeScript strict, Vite 8, Tailwind CSS 4.3, Zustand, TanStack Query |
| shared | [`packages/shared`](packages/shared) | Zod 4.6 schemas and types: the engine JSON-RPC contract, NDJSON framing and dispatch, domain enums |
| core | [`packages/core`](packages/core) | The engine in TypeScript on Node: SQLite through `better-sqlite3` 13.2 and Drizzle ORM 0.45 with drizzle-kit migrations, `@napi-rs/keyring` for secrets, pino logging; Playwright from Phase 1 |
| cli | [`packages/cli`](packages/cli) | `verdict` command on Commander: `engine --stdio` today, `run` and `mcp` later |
| model providers | (Phase 2) | SDK-less HTTP adapters: Ollama, OpenAI-compatible (local and cloud), Anthropic |
| tooling | [`package.json`](package.json) | pnpm workspaces, TypeScript 6.0, ESLint 10 (flat config, strict), Prettier 3.10, Vitest 5.1, rustfmt, clippy with `-D warnings`, `cargo test` |
| CI | [`.github/workflows`](.github/workflows) | GitHub Actions: one `CI` workflow on a Windows and Ubuntu matrix |

## Quick start

Verdict is pre-release: installers are built for tagged releases ([Install](#install)). The steps below build the workspace from source and run the gates; the CLI works from the build output (see [Command line](#command-line)).

**Requirements:**

- Node.js **22**, the version in [`.node-version`](.node-version) (22.23.2; at least 22.12.0).
- pnpm **12.8.1**, from `packageManager` in `package.json` (for example through Corepack).
- Rust stable with `rustfmt` and `clippy` ([`rust-toolchain.toml`](rust-toolchain.toml) selects them).
- Windows: the WebView2 runtime (included in Windows 11) and the Microsoft C++ Build Tools.
- Linux: the Tauri prerequisites with WebKitGTK 4.1, for example on Ubuntu 22.04 or later:

  ```sh
  sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
  ```

**Clone, install and build:**

```sh
git clone https://github.com/ayberkaarda/Verdict.git
cd Verdict
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

**Talk to the engine.** After `pnpm build`, the engine sidecar can be driven by hand: it reads one JSON-RPC request per line on stdin and answers on stdout.

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"engine.ping","params":{"message":"hello"}}' \
  | node packages/cli/dist/main.js engine --stdio
# {"jsonrpc":"2.0","id":1,"result":{"message":"hello","engineVersion":"0.0.0","receivedAt":...}}
```

`node packages/cli/dist/main.js --version` prints the engine version, and `node packages/cli/dist/main.js db check --data-dir <dir>` opens and migrates a database in `<dir>` and prints its tables as JSON.

## Building from source

The installers are built with the Tauri bundler on top of the normal build, with the requirements of [Quick start](#quick-start) and network access for the first staging:

```sh
pnpm bundle                       # compile, stage the pinned Node and the engine, bundle for this OS
pnpm bundle:smoke target/release  # check the packaged layout end to end
```

`pnpm bundle` downloads the official Node binary pinned in [`.node-version`](.node-version), verifies its SHA-256, stages it next to the app with the engine and its production dependencies, and runs `tauri build`: the NSIS installer lands in `target/release/bundle/nsis/` on Windows, the AppImage in `target/release/bundle/appimage/` on Linux. `pnpm bundle:smoke <dir>` accepts an install folder, an extracted AppImage (`squashfs-root`) or `target/release`. It starts the bundled engine with every `node` and `verdict` removed from `PATH`, checks that a managed launch is refused with `node_missing`, and runs a Quick attach run against a loopback fixture. It needs the pinned Playwright Chromium (`pnpm --filter @verdict/core exec playwright install chromium`, or `PLAYWRIGHT_BROWSERS_PATH`). CI runs both on Windows and Ubuntu 22.04, installs the NSIS package silently, and also checks that the release build opens no WebView2 debugging port.

## Command line

```sh
# Standard run against a running app; exit 1 when a p1 or p0 test fails
node packages/cli/dist/main.js run --attach http://localhost:3000 --mode standard --fail-on p1 \
  --approve-openapi "GET /api/items"

# Standard run with the dependency audit allowed for the npm registry
node packages/cli/dist/main.js run --attach http://localhost:3000 --mode standard --allow-audit-registry https://registry.npmjs.org

# Deep attach run with active probes authorised for this loopback app
node packages/cli/dist/main.js run --attach http://localhost:3000 --mode deep --allow-probes http://localhost:3000

# Export the latest run's specs as Playwright tests
node packages/cli/dist/main.js export --latest --out ./verdict-tests

# MCP server over stdio; the client may only test these folders and attach to these origins
node packages/cli/dist/main.js mcp --root ./my-app --origin http://localhost:3000
```

Exit codes of `verdict run`: `0` clean, `1` a failed test at or above `--fail-on` (`p0` by default), `2` startup, crawl or usage error, `130` cancelled. `--approve-openapi-all-parameterless` approves every parameter-free GET operation of an attached service. `--allow-audit-registry <origin>` (repeatable) allows the dependency audit for that registry origin for this invocation, stored desktop consents also apply, and `verdict mcp` accepts the same flag at launch; MCP tools cannot grant it. For MCP probes, authority comes only from `verdict mcp --allow-probes <origin>` at launch; elicitation does not authorise probes. The MCP server exposes `run_verdict`, `get_findings` and `get_failure_bundle`, and never waits for OpenAPI approval: unapproved operations are skipped.

## Testing and quality gates

| Gate | Command (from the repository root) | What it runs |
|---|---|---|
| types | `pnpm typecheck` | `tsc -b` over every package (project references) |
| lint | `pnpm lint` | The generated engine method list check (`pnpm gen:check`), ESLint with zero warnings, `cargo fmt --check`, `cargo clippy -D warnings` |
| tests | `pnpm test` | Vitest for the TypeScript packages, then `cargo test --workspace` |
| build | `pnpm build` | `tsc -b`, the Vite renderer build, then `cargo build --workspace` |
| generated code | `pnpm gen` | Regenerates the shell's method allowlist from the engine contract in `packages/shared` |

The Rust shell's method allowlist (`apps/desktop/src-tauri/generated/engine-methods.json`) is generated from the contract and never edited by hand: only methods whose exposure is `renderer` or `shell-local` enter it, and `pnpm lint` fails when the file is stale. `pnpm format` and `pnpm format:check` run Prettier and rustfmt.

### CI

Pull requests and pushes to `main` run one workflow, `CI`, as a matrix job per OS: `CI (windows-latest)` and `CI (ubuntu-latest)`. Each job installs pnpm from `packageManager`, Node from `.node-version`, stable Rust with clippy and rustfmt, caches pnpm and cargo, installs the WebKitGTK 4.1 prerequisites on Ubuntu, and runs `pnpm install --frozen-lockfile` followed by the four gates. On Ubuntu the tests run under Xvfb so no visible window is needed. The workflow token is read-only, and a pull request is merged only when CI is green.

## Security highlights

These are design commitments from the specification; the phase that implements each one also adds the tests that enforce it ([SPEC §11.2](docs/SPEC.md#112-invariants-enforced-by-tests)).

- **Renderer isolation:** no Node, no `shell`, `fs`, `http` or `process` plugin, `withGlobalTauri` off, the asset protocol disabled, one capability file for the `main` window only, a strict CSP whose `connect-src` allows only Tauri's IPC, navigation and new windows refused, devtools off in release builds ([SPEC §4.3](docs/SPEC.md#43-shell-security)).
- **Engine boundary:** a method allowlist generated from the contract, caller window and origin checks, a 1 MiB request cap, an 8 MiB bounded NDJSON reader, and Zod validation of every request inside the engine.
- **Model output:** only `TestSpec` documents, validated before execution; navigation targets resolved against the app origin and checked against the run's `OriginSet`; project content sent to the model inside tags that mark it as untrusted data.
- **Process launch:** package managers resolved to absolute paths outside the workspace, script names matched against a strict pattern, never `shell: true`, and an exactly serialised `cmd.exe` line for Windows `.cmd` shims ([SPEC §4.5](docs/SPEC.md#45-process-handling-on-windows-and-linux)).
- **Network:** a browser that reaches only the run's origins plus an allowlist (service workers blocked, WebSockets routed, redirects checked per hop), and one HTTP client in core that checks every hop's origin and connected address and caps size and time.
- **Secrets:** API keys and test credentials only in the OS keyring (Windows Credential Manager, Linux Secret Service), with a session-only fallback instead of a weaker store; keys bound to the origin they were entered for.
- **Outbound connections:** besides the app under test, Verdict itself contacts only the model provider, the one-time browser download and, after a separate opt-in, the package registry for a dependency audit ([SPEC §11.3](docs/SPEC.md#113-outbound-connections)).

## Evaluation

Latest numbers from [`eval/results`](eval/results), recorded on **2026-12-07** with `pnpm eval:smoke`: a Quick managed run per fixture, LLM-free, on a development machine (not reference hardware). The harness scores the run's event stream against each fixture's `bugs.json` ([eval/README.md](eval/README.md)).

| Fixture | Seeded defects | Found | Missed | False positives | Run time | First diagnostic event |
|---|---|---|---|---|---|---|
| [`next-app`](fixtures/README.md#next-app) | 4 | 4 | 0 | 0 | 29.9 s | 35 ms |
| [`vite-express`](fixtures/README.md#vite-express) | 5 | 5 | 0 | 0 | 12.8 s | 32 ms |

**Scenarios.** Every LLM-free scenario passed at its last full run, recorded when each of Phases 3 to 6 was merged: `catalog-econnrefused`, `server-location`, `history-diff`, `flaky`, `heal-a`, `heal-b`, `openapi`, `openapi-attach`, `visual`, `exit-codes`, `scanner`, `scanner-quick`, `probe`, `probe-hardened` and `probe-attach`. The scenarios that need a model (`llm-detection`, `standard-adaptive`) have not been run yet because no model provider was available; LLM behaviour is covered by recorded-mock tests until then.

## Project status

| Phase | Scope | Status |
|---|---|---|
| 0 | Skeleton: pnpm workspace, engine contract with `ping`, CLI `engine --stdio`, Rust shell proxy and sidecar supervision, Drizzle schema and migration, `SecretStore`, strict lint, tests, CI on Windows and Ubuntu | Done |
| 1 | Workspace trust, discovery, multi-service launch and attach mode, policy layer, crawler, Web Vitals, smoke tests, redaction, scorer, CLI `run`, fixtures and evaluation harness v0 | Done |
| 2 | Local and cloud model providers, consent, hardware calibration, planning, streamed spec generation, Settings | Done |
| 3 | Known-failure catalog, source-map stack mapping, failure analysis, deterministic critic, regression memory, flaky retry, approved self-heal | Done |
| 4 | Standard mode with adaptive rounds, spec export to `.spec.ts`, OpenAPI smoke, visual regression, MCP server | Done |
| 5 | Static security scanner and opt-in dependency audit | Done |
| 6 | Active security probes, loopback only | Done |
| 7 | Verdict's own end-to-end tests, Windows and Linux installers, first-run provisioning, demo | In progress |

Phases 0 to 6 are merged: the workspace and CI, the engine contract and sidecar, discovery, launch and attach, the crawler and smoke tests, model providers, failure analysis and regression memory, Standard mode, OpenAPI smoke, visual regression, export, the MCP server, the static security scanner, the opt-in dependency audit and Deep-mode loopback security probes. Phase 7 is in progress: the Windows (NSIS) and Linux (AppImage) installers, first-run provisioning, the trust and consent history, report sharing, Verdict's own end-to-end tests and the demo recording. Each phase's acceptance criteria are in [docs/PHASES.md](docs/PHASES.md), and the current state is tracked in [docs/STATUS.md](docs/STATUS.md). Measured run times and detection rates from the evaluation harness are in [Evaluation](#evaluation).

### Known limitations

- **Installers are unsigned and pre-release:** the Windows installer is not code-signed yet, so SmartScreen warns before it runs, and the installers come from draft releases until a version is published ([Install](#install)).
- **Not a sandbox:** managed launch runs the project's scripts and dependencies with your privileges, as a terminal would. The policies limit what Verdict itself does, not what your app does ([SPEC §1.1](docs/SPEC.md#11-scope)).
- **Redaction is best effort:** secrets are masked by pattern and by known values before anything is stored or sent, but text inside images cannot be redacted reliably, and no pattern set catches everything ([SPEC §11.1](docs/SPEC.md#111-redaction)).
- **Process containment has gaps:** a descendant that detaches between two 500 ms samples can be missed by the engine; on Linux, processes that left the sidecar's process group can survive a crash of the sidecar or the shell. An owned cgroup and a Job Object helper for the CLI are follow-ups ([ADR-0004](docs/adr/0004-process-supervision.md)).
- **SQLite driver verification pending:** [ADR-0002](docs/adr/0002-sqlite-driver-abi.md) is accepted pending Phase 0 CI measurements on Windows and Ubuntu.
- **Dependency audit egress:** Verdict pins the registry and strips the audit's environment, but it cannot see or block redirects or other requests the package manager makes itself without an egress proxy ([ADR-0007](docs/adr/0007-dependency-audit-consent.md)).
- **Probe side effects:** Deep probes act on your local app: the logout check may log out the configured test account, and the rate-limit check can send up to 20 synthetic failed logins. A loopback server that forwards elsewhere is detected only when Verdict recognises its proxy configuration ([ADR-0008](docs/adr/0008-active-security-probes.md)).
- **Scope:** managed launch supports JavaScript and TypeScript projects; other stacks are covered through attach mode only. Windows and Linux are supported; macOS is out of scope.

## Project structure

```text
Verdict/
├── apps/
│   └── desktop/           Tauri v2 app: src/ (React renderer), src-tauri/ (Rust shell, capabilities, generated allowlist)
├── packages/
│   ├── shared/            Engine JSON-RPC contract, framing and dispatch, domain enums; the allowlist generator
│   ├── core/              Engine: database (Drizzle schema, migrations, mappers), secrets; orchestrator and services from Phase 1
│   └── cli/               The verdict command: engine --stdio, db check
├── docs/                  Specification, phase plan, status, ADRs, UI design reference, design mockups
├── .github/workflows/     CI: one workflow, Windows and Ubuntu matrix
├── Cargo.toml             Rust workspace
├── package.json           Root scripts: typecheck, lint, test, build, gen, format
└── pnpm-workspace.yaml
```

`fixtures/` (demo apps with seeded, labelled bugs) and `eval/` (the evaluation harness) arrive in Phase 1.

## Documentation

| Document | Contents |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | Product and technical specification: speed budget, architecture, shell security, policy layer, trust model, TestSpec DSL, data model, health score, failure analysis, UI, security and privacy |
| [docs/PHASES.md](docs/PHASES.md) | Phase plan with scope and acceptance criteria for phases 0 to 7, the working agreement and the definition of done |
| [docs/adr/](docs/adr/) | Architecture decision records: [0001](docs/adr/0001-monorepo-core-package.md) monorepo with a shell-independent core, [0002](docs/adr/0002-sqlite-driver-abi.md) SQLite driver, [0003](docs/adr/0003-testspec-dsl.md) TestSpec DSL, [0004](docs/adr/0004-process-supervision.md) process supervision, [0005](docs/adr/0005-tauri-shell-node-sidecar.md) Tauri shell with a Node sidecar, [0006](docs/adr/0006-openapi-approval-and-origin-binding.md) OpenAPI operation approval and origin binding, [0007](docs/adr/0007-dependency-audit-consent.md) dependency audit consent, [0008](docs/adr/0008-active-security-probes.md) active security probes, [0009](docs/adr/0009-os-user-is-the-boundary.md) no in-app accounts, the OS user is the boundary |
| [docs/DESIGN.md](docs/DESIGN.md) | UI design reference: tokens, Tailwind theme mapping, components, screen layouts |
| [docs/STATUS.md](docs/STATUS.md) | Current phase, open pull request, last CI result, next step |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Branches and commits, gates before a pull request, generated files |

## Contributing

This is a personal portfolio project and is not open for outside contributions at the moment; issues and suggestions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) describes the workflow: one branch per change, small focused commits, the gates to run before a pull request, and green CI before merge. The generated engine method list is never edited by hand; regenerate it with `pnpm gen`, because `pnpm lint` fails when it differs from the contract.

## License

Released under the [MIT License](LICENSE).
