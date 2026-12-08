# Verdict — Product and Technical Specification

Status: living document. The phase plan lives in [PHASES.md](PHASES.md), decisions in [adr/](adr/), current progress in [STATUS.md](STATUS.md).

---

## 1. Product

Verdict is a **local-first desktop application** that answers one question within minutes: *"Does my project work, what is broken, why, and how do I fix it?"*

The developer selects a local project folder (or an already running URL) and presses **Run Verdict**. Verdict discovers the project, starts it, explores it in a real browser, generates and runs tests, and delivers a verdict.

Reference category: agentic end-to-end testing services (for example TestSprite), which run in the cloud. Verdict differs in five ways:

- **Local-first; cloud models optional with explicit consent.** Source code never leaves the machine by default. The default LLM runs locally (Ollama, or any OpenAI-compatible server on a loopback address such as LM Studio, llama.cpp or vLLM). Any other model is usable with its API key: Anthropic natively, and every OpenAI-compatible cloud endpoint (OpenAI, Google Gemini, Groq, OpenRouter, Mistral, …) (§3.5). A cloud provider is used only after an explicit consent, bound to its origin, that states which redacted data will leave the machine; the UI then shows a persistent "Cloud model" badge (§4.8, §11.3).
- **Speed is a first-class requirement.** Quick mode delivers its first verdict in **≤ 5 minutes** (§3).
- **The LLM writes specs, not code.** Tests are produced as `TestSpec` DSL documents and executed by a deterministic runner. LLM output is never `eval`ed, spawned or used as a path ([ADR-0003](adr/0003-testspec-dsl.md)).
- **Regression memory.** Specs that passed before are kept and run first next time, so Verdict can answer "what worked yesterday and is broken today".
- **Failure bundles.** Every failure arrives as one package: failing step with neighbours, screenshot, ARIA snapshot, console and network evidence, root-cause hypothesis backed by cited observations, and a suggested patch that is mechanically checked before it is shown.

User story:

```
1. Pick a project folder (or paste a running local URL)
   - first time only: confirm that the folder is trusted (§4.8); an untrusted folder can only be attached to
2. Press [Run Verdict]
3. Within 30 s the first diagnostic results stream in (app up? homepage OK? page errors?) (§3.1)
4. Within 5 min: Quick verdict — health score, broken flows, failure bundles
5. Optionally continue with Standard or Deep mode (adaptive tests, SAST, security probes)
```

### 1.1 Scope

- **Managed launch** (Verdict starts the app) supports JavaScript/TypeScript projects driven by `npm`, `pnpm`, `yarn` or `bun`, including workspaces with several services.
- **Attach mode** (§4.6) tests any app that already runs on a local URL, whatever its stack. This is how Python, PHP, Ruby, Go or .NET apps are covered.
- Route extraction for non-JS frameworks (Laravel, Rails) is best effort and only enriches attach-mode runs.
- Supported host platforms: Windows (primary) and Linux. macOS is out of scope.
- **Single user; no accounts.** Multi-user, team and server modes are out of scope. Verdict has no in-app accounts or roles: the OS user is the security and privacy boundary ([ADR-0009](adr/0009-os-user-is-the-boundary.md)). A role system only makes sense with a shared server mode (server-side authorization, SSO/OIDC, TLS, tenant isolation, audit), to be designed after Phase 7.
- **Not a sandbox.** Verdict does not contain the user's own application. Managed launch runs the project's scripts and dependencies with the user's privileges, exactly as running them in a terminal would. This is why managed launch requires a trusted workspace (§4.8). `CommandPolicy` and `NetworkPolicy` limit what *Verdict itself* invokes and where *Verdict's* browser and HTTP clients connect; they do not restrict files, credentials or network access of the processes the project starts.

**Host prerequisites.**

- Managed launch: Node.js and the project's package manager (`npm`, `pnpm`, `yarn` or `bun`) installed on the host, outside the project folder (§4.5). Verdict does not bundle a package manager. When none is found, the user is told what is missing and attach mode remains available.
- Browser: the packaged app does not ship a Playwright browser. On first run it downloads the Chromium build that matches its pinned Playwright version into the app data directory, with visible progress and a retry option (§1.2, §11.3).
- LLM: a local server (Ollama, or an OpenAI-compatible server) or, after consent, a cloud provider API key for LLM features; without one, Verdict runs LLM-free (Phase 1 behaviour).
- Desktop app: the engine runs on a Node runtime bundled with the app ([ADR-0005](adr/0005-tauri-shell-node-sidecar.md)), so attach mode needs no Node on the host. On Linux the app uses WebKitGTK 4.1 (for example Ubuntu 22.04 or later).

### 1.2 First-run provisioning

The packaged app checks the host prerequisites of §1.1 on first run and whenever the user asks (`engine.provisioning.status`, detected afresh on every call; it contacts nothing):

- **Host tools.** Node and each package manager (`npm`, `pnpm`, `yarn`, `bun`) are looked up on the user's `PATH` outside any project folder (no project-local `node_modules/.bin`, never the Node bundled with the app). Each is reported as found (absolute path and the version its fixed `--version` command prints) or missing. Managed launch is possible when Node and at least one package manager are found.
- **Browser.** The Chromium build the pinned Playwright needs is reported as installed (with its version), missing or downloading. It lives in the app data directory unless `PLAYWRIGHT_BROWSERS_PATH` points to a pre-provisioned browser, which Verdict uses as is and never downloads into.
- **Download.** `engine.provisioning.browser.install` starts the download and returns at once with a download id (the running one, if a download is already in progress); progress arrives as `engine.provisioning.progress` notifications (`downloadId`, `phase`: `resolving`, `downloading`, `extracting`, `verifying`, then `done`, `failed` or `cancelled`; `bytes`, `total` when known). `engine.provisioning.browser.cancel` stops it and removes partial files. A failed download can be retried; nothing partial is ever used. The download contacts only the destination in §11.3.
- **Fallback.** Without Node, a managed run start is refused with `node_missing` and a message that names what is missing and how to install it; attach runs are never refused for it. A missing package manager is reported by the check and by the run's startup diagnosis.

---

## 2. Technology stack

| Layer | Choice | Notes |
|---|---|---|
| Workspace | pnpm workspaces monorepo | [ADR-0001](adr/0001-monorepo-core-package.md) |
| Desktop shell | Tauri v2 (Rust, stable toolchain); Rust-side plugins: dialog, opener | thin proxy and sidecar supervisor ([ADR-0005](adr/0005-tauri-shell-node-sidecar.md)); system webview (WebView2 / WebKitGTK 4.1) |
| Renderer | React 18, TypeScript strict, Vite, Tailwind v4, Zustand, TanStack Query over `engine_call` | no Node, no plugins; one command (§4.3) |
| Engine IPC | JSON-RPC 2.0 as NDJSON over the sidecar's stdio (`verdict engine --stdio`) | method allowlist generated from `packages/shared` |
| Core / engine | TypeScript strict, Node (bundled with the desktop app, host Node for the CLI), `pino` logging | no shell or UI imports in `packages/core` |
| Secrets | `@napi-rs/keyring` (OS keyring: Windows Credential Manager, Linux Secret Service) | `SecretStore` in core, shared by desktop and CLI; session-only fallback ([ADR-0001](adr/0001-monorepo-core-package.md)) |
| Browser automation | Playwright programmatic API (not the CLI) | one `Browser`, many `BrowserContext`s |
| Database | SQLite + `better-sqlite3` + `drizzle-orm` + drizzle-kit migrations, WAL mode | opened only from Node; [ADR-0002](adr/0002-sqlite-driver-abi.md) |
| Validation | Zod v4 for every engine message, tool I/O and LLM output | JSON Schema via built-in `z.toJSONSchema()` |
| LLM | `AIProvider` interface: `OllamaProvider`, `OpenAICompatibleProvider`, `AnthropicProvider` | SDK-less HTTP adapters over `SafeHttpClient`; structured output, streaming, abort (§3.5) |
| Static analysis | `@typescript-eslint/typescript-estree` or `ts-morph` for route and form extraction | no semgrep (too heavy) |
| Source maps | `@jridgewell/trace-mapping` | stack trace → `file:line:column`; maps fetched through `SafeHttpClient` |
| Node-side HTTP | in-house `SafeHttpClient` (§4.4) | the only HTTP client in `packages/core`; per-hop origin and address checks, size and time caps |
| Accessibility | `@axe-core/playwright` | deterministic signal |
| Visual diff | `pixelmatch` + `pngjs` | |
| Patch checks | `diff` (`parsePatch`, `applyPatch`) | in-memory only |
| URL patterns | in-house linear-time matcher (§5.1) | small grammar, no regular expressions, no glob library |
| OpenAPI | `@apidevtools/swagger-parser` + `ajv` | GET smoke; external `$ref` resolution disabled (§9.4) |
| Tests | Vitest (unit), `cargo test` (shell), desktop E2E from Phase 7 | Wall-clock acceptance tests (`*.timing.test.ts`) run in their own single-worker Vitest project (`pnpm test:timing`), one file at a time, so parallel load cannot skew them. E2E: WebView2 over CDP with Playwright on Windows, `tauri-driver` under Xvfb on Ubuntu (ADR-0005) |

Lint rules that are errors: `@typescript-eslint/no-explicit-any`, `import/no-cycle`, `no-restricted-imports` (`@tauri-apps/*` inside `packages/core` and `packages/shared`; `@verdict/core` and Node built-ins inside the renderer), `no-restricted-globals` (`require`, `process` in the renderer). Rust: `cargo clippy -- -D warnings`.

---

## 3. Speed budget (non-negotiable)

This is the most important section. By default everything is local, so there is no network latency, but a local LLM is slower than a cloud one. The architecture has to make up for that. The budgets below are the same for every provider; a faster (for example cloud) model only raises the calibrated number of tests (§3.5).

### 3.1 Modes and deadlines

```ts
type RunMode = 'quick' | 'standard' | 'deep';

interface RunBudget {
  totalMs: number;
  maxTests: number;          // upper bound; the calibrated value may be lower (§3.5)
  llmCalls: number;          // every inference request, including calibration and retries (§3.2)
  adaptiveRounds: number;
  sast: boolean;
  securityProbes: boolean;
  scanMs: number;
  scanReserveMs: number;
  probeMs: number;
  probeReserveMs: number;
}

const BUDGETS: Record<RunMode, RunBudget> = {
  quick:    { totalMs: 5 * 60_000,  maxTests: 25,  llmCalls: 6,  adaptiveRounds: 0, sast: false, securityProbes: false, scanMs: 0,       scanReserveMs: 0,      probeMs: 0,      probeReserveMs: 0 },
  standard: { totalMs: 15 * 60_000, maxTests: 80,  llmCalls: 20, adaptiveRounds: 2, sast: true,  securityProbes: false, scanMs: 90_000,  scanReserveMs: 30_000, probeMs: 0,      probeReserveMs: 0 },
  deep:     { totalMs: 45 * 60_000, maxTests: 200, llmCalls: 60, adaptiveRounds: 5, sast: true,  securityProbes: true,  scanMs: 180_000, scanReserveMs: 60_000, probeMs: 90_000, probeReserveMs: 45_000 },
};
```

- `RunOrchestrator` enforces the global deadline. When it expires, a **partial report** is produced from everything gathered so far. "Timed out, no results" never happens.
- Each phase has its own sub-budget. Quick mode: discover 20 s, app start 60 s, plan 45 s, generate 60 s, run 120 s, analyze 45 s. An exhausted phase is shortened, never fatal.
- For runs that scan, ADAPTING stops when remaining time is below `max(2_000, scanReserveMs + probeReserveMs + 2_000)`; scanning is capped by `scanMs`. Deep reserves 45 s for probes after scanning; PROBING receives `min(probeMs, remaining time)`.
- **One test cap.** `maxTests` caps every test of a run together, smoke and generated alike. Smoke specs take their share as pages are discovered; planning and generation get what is left (`min(calibratedMaxTests, maxTests - accepted)`, §3.5). Once the cap is reached, further pages are crawled but not tested, and a run with no room left plans and generates nothing (`planning` and `generating` reported `skipped`). LLM-generated specs are counted on their own in the report.
- **First result.** The 30 s first-result target means the first *diagnostic* event (`service_status`, `page_discovered` or a finished smoke test) on a **warm** project: dependencies installed, `ProjectAnalysis` cached and the launch plan persisted. A cold start (install, first discovery) is not bound by it. A diagnostic is not a completed test: "app failed to start: EADDRINUSE" counts. If startup consumes its sub-budget, the run ends with a partial diagnostic report (service status, stderr tails, catalog diagnosis) instead of waiting for the global deadline.
- An `AbortSignal` flows through every LLM stream, Playwright action, child process and DB batch. Cancel stops everything within **2 s**, including every process Verdict started and every descendant it observed (§4.5). Processes Verdict did not start (attached or reused services) are never stopped.

### 3.2 Deterministic first

Everything that can be learned without the LLM is learned without it. LLM calls are counted and logged.

**One call counter.** Each run has a single `LlmCallBudget` initialised from `budget.llmCalls`. It is debited **before** every inference request is sent: calibration, planning, generation, every parse retry, failure analysis and scanner verification (Phase 5). A request that cannot be debited is not sent and the caller takes its deterministic fallback. Model-list and keep-alive requests that produce no completion are not inference requests and are not counted.

The debit happens in the provider gate (§3.5) as the request is authorised, so callers never debit a request that goes through it. Each debit records the `LlmPurpose` of the call that sent it (`calibrate`, `plan`, `generate`, `analyze_failure`, `verify_finding`). The purpose belongs to the call, not to the gate: it is carried in the call's async context to every request the call sends, its fallback retries included, so overlapping calls cannot be attributed to each other. The same purpose is written to `ai_runs.purpose` and set on the call's `llm_token` events; `summary.llm.calls` and `run_metrics` count debits by purpose, and `summary.llm.analysisSlots` reports the slots left. A Settings `[Recalibrate]` is not part of a run and gets its own counter of 1 (§10).

LLM calls in Quick mode (at most 6):

1. `calibrate`: only when no cached calibration exists for this model and machine (§3.5); usually 0
2. `plan`: project summary + discovered route/form inventory → test plan (one call, JSON schema)
3. `generate`: plan → `TestSpec[]` (one call, streamed, §3.5)
4. `analyze_failure`: one call per **unique** failure group that the known-failure catalog (§8.2) could not explain, while the counter allows

With a cached calibration and no retries, 4 analysis slots remain. Each calibration or retry removes one analysis slot; analysis never borrows beyond the counter.

**Adaptive rounds (Standard and Deep).** After ANALYZING, each round asks the planner model for at most **8** follow-up specs (`ADAPTIVE_SPECS_PER_ROUND`), fewer when `maxTests` or the calibrated estimate leaves less room, then runs and analyses them. Focus areas are chosen deterministically (failed tests, then findings by severity, then pages without a non-smoke spec) and never repeat across rounds. A returned spec is admitted only if it passes the spec validator and the adaptive gate: its slug and step list are new among the run's and kept specs, it does not match a blocked kept or retired identity, its first step is a `goto`, and every `goto` resolves into the `OriginSet` and a discovered route or crawled page. Admitted specs have origin `adaptive`. Failure analysis keeps **one LLM call reserved for every adaptive round still to come** and never borrows from that reserve. Rounds stop on the round cap, no model, call or test cap, under 2 s left, no new targets or nothing new admitted; with no model the first round is `skipped` without a call.

Scanner verification follows deterministic scanning and considers findings below 0.8 confidence, most severe first. It uses the analyzer role and `verify_finding` purpose, only calls left after adaptive rounds, and has no reserved calls. For code findings the whole file is redacted before the ±30-line excerpt is built; private-key blocks are withheld and secret findings send metadata only. Project text is enclosed in escaped untrusted-content blocks. Outcomes are `deterministic`, `llm_confirmed` (counts only at confidence ≥ 0.8), `llm_rejected` (kept, not scored) or `unverified` (not scored).

Deterministic work (no LLM):

- Framework, package manager, workspace layout and dev command detection (`package.json`, lockfiles, `pnpm-workspace.yaml`, `turbo.json`, config files, README regex)
- Route inventory: Next.js (`app/`, `pages/`), React Router (`createBrowserRouter`, `<Route path>`), Vue Router, Express/Fastify/Hono/NestJS (`app.get(...)`, decorators); Laravel `routes/*.php` and Rails `routes.rb` best effort, via AST or regex
- Form and input inventory on the live page: Playwright `getByRole('form' | 'textbox' | 'button')` plus `locator('body').ariaSnapshot()`
- Link crawler: BFS from the homepage, same origin, max depth 2, max 40 pages. Per page: main-document HTTP status, page errors (uncaught exceptions, `page.on('pageerror')`), console errors (`console.error` messages, counted separately), HTTP error responses (completed responses with status ≥ 400, `page.on('response')`), transport failures (`page.on('requestfailed')`: DNS, connection refused, aborted), axe result, Web Vitals (§9.3), screenshot (JPEG q=60)
- Smoke specs, one per discovered page: `goto` followed by `expect_document_status` (2xx), `expect_no_page_errors` and `expect_no_server_errors` over a 2 s observation window (§5). All listeners are installed on the context before navigation, so nothing between request and listener registration is missed
- OpenAPI smoke specs when an OpenAPI document is found (§9.4)
- Auth detection: a login route plus a form with `type=password` → `hasAuth: true`. Demo credential patterns (`test@`, `admin@`, `password`) are searched in `.env.example`, README and seed files
- Known-failure diagnosis (§8.2)

### 3.3 Parallelism

- Playwright: one `Browser`, N parallel `BrowserContext`s, with N = `max(1, min(os.cpus().length - 1, 4))` (configurable, never below 1). Each test gets its own context. If auth is needed, `storageState` is captured once and shared, so there is no login per test.
- AuthBootstrap (`bootstrapAuth`) performs that login. Credentials come from a `TestCredentialSource`: `TestCredentialStore` in the desktop engine (one keyring entry, `test-credentials`, holding username and password together; session-only when there is no keyring, §11.1; loaded values join the redactor's dynamic set), environment variables in the CLI. Without credentials it returns `skipped`. The login runs in a policed context from the pool against a login page that must be on an `OriginSet` origin, with a 30 s overall and 5 s per-action timeout. The captured state is filtered (`filterStorageState`) to cookies whose domain matches an `OriginSet` host and storage of `OriginSet` origins only, and written inside the run folder with file mode `0600`. A failed login is reported with the credentials masked and redacted, never thrown: the run continues unauthenticated.
- AuthBootstrap wiring. The run's `AuthStage` names the credentials and, optionally, the login page. The desktop engine's stages (`createEngineRunStages`) always carry the `TestCredentialStore` over the engine's `SecretStore` (the credentials saved through `engine.auth.credentials.set`), opened when a run loads them; session-only without a keyring. The CLI reads `VERDICT_TEST_USERNAME` and `VERDICT_TEST_PASSWORD` for the current run (session-only, never stored). The login page is the JSON login spec given with `--login-spec <path>` (validated; a refusal names the fields, never their values; its base URL defaults to the run's entry origin; `--login-spec` without both variables is a usage error) or, without it, the login form a generated `auth` spec describes. The orchestrator logs in once, before the first spec that requires authentication, and only those specs get the storage state. A spec with `requiresAuth` is skipped with a reason, never failed, when there is no auth (no credentials: "requires authentication; no test credentials are configured"; no login page known once generation ended) or the login failed.
- The crawler uses the same context pool.
- LLM calls are sequential (one model request at a time, for local and cloud providers alike), so there are few of them and they are large. Streaming lets the UI show the first token right away.
- Concurrency limits use `p-limit` or a small in-house semaphore.

### 3.4 Cache and incremental work

- `ProjectFingerprint = sha256(package.json files + lockfile + route files + config files)`. If the fingerprint is unchanged, `ProjectAnalysis` is read from the DB and discovery is skipped.
- If `node_modules` exists and the lockfile hash is unchanged, install is skipped.
- If something already listens on a service's expected port, Verdict reuses it only if it can identify it (the PID owning the port is a process Verdict started earlier for this project and recorded, or its command line runs inside the project folder; this identifies the process, not the app it serves, and is a heuristic the UI labels as such) or the user explicitly confirms reuse. An unidentified listener is never sent credentials or probes without confirmation; CLI users approve it with `--reuse-unidentified service=<name>` or `--reuse-unidentified port=<n>`; the flag is repeatable and each value approves only the listener it names. `--yes` does not approve reuse of an unidentified listener. The UI then says "reusing running app on :3000". A reused service is treated like an attached one: it is never stopped by Verdict (§4.5).
- Specs that passed are stored with lifecycle `test_specs.status = 'kept'` (§6). A new run executes them first (regression), then the new ones. The generator receives the slugs and titles of existing specs with the instruction not to duplicate them: the specs it accepted in the same call first, then the project's kept specs (`SpecStore.keptIdentities`); when the input budget is short, kept titles are cut before accepted ones. `SpecValidator` refuses a new spec whose slug or normalised steps match a kept or retired spec, and the orchestrator does not admit one either.
- A kept spec whose `goto` path no longer matches a discovered route or a crawled page is retired, but only after a **complete** crawl of a project whose routes were discovered: a crawl that left links unvisited at its page limit, reached its depth limit or failed to load a page may have missed a route that still exists, so nothing is retired after it (the run log says why).
- Playwright browsers are downloaded once; `PLAYWRIGHT_BROWSERS_PATH` points into the app data directory.

### 3.5 LLM optimisation

- **Provider adapters.** Three `AIProvider` adapters, each a plain HTTP client over `SafeHttpClient` (§4.4); no vendor SDK is used, so every request is visible to the redactor, the call counter and the network checks:
  - `OllamaProvider`: Ollama's native API.
  - `OpenAICompatibleProvider`: any server that implements the Chat Completions API. Cloud: OpenAI (GPT models, and Codex models where they are served on Chat Completions), Google Gemini through its OpenAI-compatible endpoint, Groq, OpenRouter, Mistral. Local: LM Studio, llama.cpp `llama-server`, vLLM. Models that are only available through another API (for example OpenAI's Responses API) are out of scope for this adapter.
  - `AnthropicProvider`: Anthropic's native Messages API, for Claude models.
- **Provider profiles.** A profile is `{ id, label, adapter, baseUrl, apiKeyRef?, local }`. Built-in profiles come with base URL and model-list endpoint pre-filled: "Ollama (local)" (`http://localhost:11434`), "LM Studio (local)" (`http://localhost:1234/v1`), "OpenAI" (`https://api.openai.com/v1`), "Anthropic" (`https://api.anthropic.com`), "Google Gemini" (`https://generativelanguage.googleapis.com/v1beta/openai`), "Groq" (`https://api.groq.com/openai/v1`), "OpenRouter" (`https://openrouter.ai/api/v1`) and "Custom OpenAI-compatible". Profiles (without keys) are stored in `settings` (§6). A base URL is stored as origin plus path prefix without a trailing slash; one with a query, a fragment or credentials is refused on save, and a stored profile with one is sent nothing, because adapters append their routes as text and a query would hide the route from the gate's inference detection. Model ids a provider lists reach the front end only if the redactor leaves them unchanged (no loaded key, test credential or secret pattern in them), and such an id is never stored as a classification.
- **API keys.** A cloud profile needs a paid API key from the vendor's developer platform. Consumer chat subscriptions (ChatGPT Plus, Claude Pro and similar) are not API keys and cannot be used; Settings says so in one line (§10). Keys are kept only in the OS keyring through `SecretStore` (§11.1); `apiKeyRef` names the keyring entry. A key is never written to the DB, `settings`, logs, `run_events`, `ai_runs` or reports, and is added to the redactor's dynamic set as soon as it is loaded. The adapter attaches it (`Authorization: Bearer` for OpenAI-compatible servers, `x-api-key` for Anthropic) only to requests whose origin equals the profile's origin.
- **Key binding.** Each key binding (the `apiKeyRef`, or the environment variable a profile names for the CLI) is stored with the canonical origin it was entered for, and a key is attached only when that bound origin equals the profile's current origin. Changing a profile's base URL to another origin clears the binding before any request, model listing and connection test included; the user enters a key for the new origin. A new cloud consent authorises sending prompts to an origin, never transferring a key that was entered for another one. Every stored key gets a fresh keyring entry named `provider-api-key:<profile id>:<origin digest>:<nonce>`, and the entry's value records the origin next to the key. A read returns the key only if all three agree with the profile's current origin: the binding's origin, the entry name's profile and origin digest, and the origin stored in the entry. A replaced or cleared entry is deleted; if the keyring cannot delete it, it is never read again, because a new binding never reuses an entry name.
- **Model routing.** Two roles, each with its own profile **and** model: `planner` (planning and generation) and `analyzer` (failure analysis, and scanner verification from Phase 5). They may use different providers, for example a small local coder model for planning and generation and a cloud model for analysis. Settings has a picker per role, filled from the selected profile's model list (`/api/tags` for Ollama, `<base>/models` for OpenAI-compatible servers, `GET /v1/models` for Anthropic, paginated). No model name is hard-coded; the docs list a recommended local class (7–8B instruct coder model, 4-bit quantised).
- **Provider endpoint.** A profile is **local** if its base URL resolves to a loopback address (`localhost`, `127.0.0.1`, `[::1]`), checked on the connected address; such a profile may use `http:`. Every other profile is a **cloud provider**, including a server elsewhere on the LAN: it must use `https:` and needs the cloud provider consent for its exact origin (§4.8) before **any** request to that origin: model listing, connection test and calibration included, not only requests that carry project data. A loopback address does not make a *model* local: Ollama can serve cloud-backed models through the local server (names with a `-cloud` suffix, or models its API reports as remote). Such a model is classified **cloud**: selecting it needs a cloud consent that names Ollama's cloud service (`https://ollama.com`) as the destination, and it shows the "Cloud model" badge. A name without the suffix can still be a remote-backed alias, so an Ollama model is classified before anything is sent for it: a name ending in `-cloud` or `:cloud` is cloud, otherwise the server's own model list (`/api/tags`, whose entries report `remote_host` or `remote_model` for remote models) decides. The gate lists the models itself before a model's first warm-up, calibration or inference (a local-only request for a loopback Ollama) and refuses a model the list does not contain (`model_unclassified`). Classifications are persisted per profile, canonical origin and model in `settings` (key `ai.ollamaModelClasses`, at most 2,000 entries, oldest dropped first), so a role restored after a restart keeps its classification. Settings and runs share this one store, so a run sees what the last Settings listing learned. A custom loopback profile (a proxy or gateway the user runs) is a **user-trusted endpoint**: Verdict cannot see where it forwards requests, treats it as local because the user configured it, and Settings labels it so. Provider requests go through `SafeHttpClient` (§4.4) with redirects to other origins refused, so neither prompts nor the key can be redirected elsewhere. They do not use its default 10 s total timeout: the total timeout is the smaller of the remaining phase sub-budget and the remaining run deadline, plus a separate idle timeout (default 30 s without a received byte, which also covers model loading).
- **Provider gate.** Adapters reach the network only through a `ProviderGate` built per profile (and, in a run, per role). The gate builds the adapter on its own guarded HTTP client (`gate.createProvider()`); `gate.wrap()` refuses an adapter that sends through any other client, so no request, retry included, bypasses the per-request check. Every request is checked before it is sent: its origin must equal the profile's canonical origin (`origin_mismatch` otherwise); an Ollama model named in the body must be classified (above); every consent the destination needs must be stored, the endpoint origin and, for a cloud-backed Ollama model, Ollama's cloud origin (`consent_required`); credential headers set by the caller (`authorization`, `x-api-key`, `cookie` and similar) are stripped and only the key bound to that origin is attached; prompt text (`messages[].content`, `system`, `prompt`) is redacted with the run's current redactor plus the bound key (§11.1); and an inference POST (`/chat/completions`, `/v1/messages`, Ollama `/api/chat` or `/api/generate` with messages or a prompt) is debited last, so a refused request costs nothing (§3.2). The fallback-retry hook only asks whether a debit is still possible; the retry itself is debited when it passes the gate. Settings actions that send no completion (model list, connection test) use a gate without a counter.
- **Structured output.** The JSON Schema comes from `z.toJSONSchema()` applied to the LLM-facing schema. Complete request payloads (paths are relative to the profile's base URL):
  - Ollama `POST /api/chat`: `{ model, messages, stream, format: <schema>, options: { temperature: 0 }, keep_alive }`. Ollama's cloud service does not support structured outputs, so a cloud-backed model (classified as above) is sent no `format` field: the schema instruction is appended to the system prompt instead, and the answer is validated with Zod like any other.
  - OpenAI-compatible `POST <base>/chat/completions`: `{ model, messages, stream, temperature: 0, response_format: { type: 'json_schema', json_schema: { name: 'verdict_<purpose>', strict: true, schema: <schema> } }, stream_options: { include_usage: true } }`.
  - Anthropic `POST /v1/messages` with header `anthropic-version: 2023-06-01`: `{ model, system, messages, max_tokens, stream, temperature: 0, tools: [{ name: 'verdict_<purpose>', description, input_schema: <schema> }], tool_choice: { type: 'tool', name: 'verdict_<purpose>' } }`. The forced tool call is the structured output, sent with fine-grained tool streaming enabled: the default tool stream may buffer a whole top-level property, and for `{ "specs": [...] }` that property is the entire batch. Its streamed `input_json_delta` fragments feed the incremental JSON parser exactly like a streamed text answer. Models that reject a forced `tool_choice`, or that support Anthropic's native JSON-schema output, use that output mode instead. `max_tokens` is set from the phase's output budget.
  **Wire schemas.** The generated schema (without its `$schema` marker) is sent as is where nothing enforces a vendor subset: Ollama's `format`, a forced tool's `input_schema`, the schema in a system prompt. Where a vendor's constrained decoder accepts only a subset of JSON Schema, the adapter sends a converted wire schema and still validates the decoded value with the original Zod schema:
  - Both forms: annotations (`$id`, `$comment`, `examples`, `default`, `readOnly`) are dropped; `oneOf` becomes `anyOf` (discriminated-union branches are disjoint); every object gets `additionalProperties: false`; a `pattern` with lookaround, backreferences or `\b`, and any keyword outside the vendor's supported set, is removed and kept as a hint appended to the description (`Constraints: {...}`).
  - OpenAI strict (`json_schema.strict: true`): every property is listed in `required`; a property that was optional and does not accept `null` becomes `anyOf: [<schema>, { type: 'null' }]`. Numeric bounds, `pattern`, `format`, `minItems` and `maxItems` are kept; string lengths are hints.
  - Anthropic native output (`output_config.format`): numeric bounds, string lengths and `maxItems` become hints, `minItems` above 1 is lowered to 1, only Anthropic's supported `format` values are kept, and an `anyOf` next to other keywords is rewritten so the shared keywords are copied into every branch.
  - **Null filtering.** The `null` members that the OpenAI strict form forces for optional fields would fail the original schema. The property names made nullable that accept `null` nowhere in the original schema are collected, and a streaming filter removes `"<name>": null` members from the model output, before the incremental JSON parser and Zod validation see it, holding back only the member being decided. Text that is not valid JSON passes through unchanged.
  A `json_schema` rejection that names this request's schema as invalid is retried without strict mode but not recorded in the capability table, because it says nothing about the model.
  Servers differ in which schema keywords they honour, so the parsed output is always validated with Zod; constrained decoding is an optimisation, not the validation step. If a server rejects an optional field (`json_schema`, `stream_options`, or `temperature`, which some reasoning models refuse), the adapter retries once without the rejected field (for `json_schema`, falling back to `response_format: { type: 'json_object' }` plus the schema in the system prompt); it never drops `stream`, because streaming is what overlaps generation with execution. This retry is debited (§3.2) and the result is cached in the capability table. A parse failure gets **one** retry, then a deterministic fallback (for example, continue with smoke specs only if planning fails).
- **Capability table.** Chat Completions compatibility does not imply that every feature combination works. Per profile and model, Verdict records: streaming together with strict `json_schema`; incremental streaming of tool input (Anthropic: verified to emit the first spec while later specs are still being generated); and no-completion `keep_alive` (Ollama adapter only). Built-in profiles ship known values: for example Groq does not accept streaming with strict schema, so Groq generation uses streaming JSON mode (`json_object` plus the schema in the system prompt) with local Zod validation. Unknown endpoints learn their values from the one debited fallback retry above. If no supported mode streams a batch incrementally, generation runs **non-overlapped**: the batch is validated when it is complete and then queued, which costs speed but not correctness.
- **Provider errors.** Error bodies and in-stream error events are provider-controlled and may echo the prompt or a key, so their text never reaches an error message, a log line, an event or a front end; it is read only to decide which optional field a 400/422 rejected. Every failure becomes a `ProviderError` with a code and a fixed local message: `http_status` ("The provider answered <status>", plus the error class only if it matches `[a-z_]{1,64}`), `redirect_refused`, `rejected_field`, `stream_error` ("The provider reported an error mid-stream"), `incomplete`, `protocol`, `refused`, `timeout`, `aborted`, `network` (an unrecognised failure is "Provider request failed", the original kept only as the cause). `[Test connection]` returns only the code, the local message and the status. A completion counts as successful only on a normal stop: a stream that ends without the completion signal, or a truncated answer (OpenAI-compatible `finish_reason: length`, Anthropic `stop_reason: max_tokens` or `model_context_window_exceeded`, Ollama `done_reason: length`), is `incomplete`; a content-filter stop (`finish_reason: content_filter`), a refusal delta or `stop_reason: refusal` is `refused`. Specs validated before an `incomplete` end are kept (streaming spec generation, below). `refused`, `rejected_field` and `aborted` are not recoverable, so they get no automatic retry.
- **Hardware calibration.** During warm-up (below), if no fresh calibration is cached, the provider generates a fixed short completion; this request is debited from the call counter (§3.2). Throughput comes from the provider's own counters where available:
  - Ollama: `tokensPerSec = eval_count * 1e9 / eval_duration` (`eval_duration` is in nanoseconds); a missing or zero `eval_duration` falls back to wall time.
  - OpenAI-compatible: `usage.completion_tokens / (wall time from first to last streamed token)`. If the server reports no `usage`, completion tokens are estimated with `estimateTokens()` on the received text and the calibration is marked `estimated`.
  - Anthropic: `usage.output_tokens` from the final `message_delta` event, divided by the wall time from first to last streamed token.
  The completion must parse as the fixed calibration answer (`{ "numbers": [...] }` with at least one number); otherwise the calibration fails and nothing is cached. The result is cached per profile, model and machine and refreshed every 7 days or on `[Recalibrate]`. Calibration measures the `planner` role's model, because generation is what it predicts. For a cloud provider the measurement includes network time, which is what matters for the budget.
  `calibratedMaxTests = clamp(floor(generateBudgetSec * tokensPerSec / AVG_SPEC_TOKENS), 1, budget.maxTests)` with `AVG_SPEC_TOKENS ≈ 250`. Estimates below 5 are allowed and shown as such. A fast model (typically a cloud provider) simply reaches the mode's `maxTests` cap; the budgets themselves never change with the provider. The mode picker shows the resulting estimate ("~18 tests on this machine"). The estimate predicts *generated* specs; *accepted* (passed validation) and *executed* specs are counted separately in `run_metrics`.
- **Streaming spec generation.** The generator streams `{ "specs": [ ... ] }`. An incremental JSON parser emits each array element as soon as it closes; the element is validated (`TestSpecSchema` + `SpecValidator`) and pushed onto the runner queue right away. Test execution overlaps with generation instead of waiting for the full answer (except in non-overlapped mode, see the capability table). If the stream fails midway for a recoverable reason (disconnect, server error, the generate phase's own sub-budget), specs that were already validated are kept and keep running; the incomplete tail is discarded. If the abort comes from the global deadline or from cancel, queued and active specs are cancelled as well; accepted specs are still persisted as records (`skipped`) and listed in the partial report. If a retry is debited, the generator receives the slugs of the specs already accepted, and duplicates (same slug, or same normalised step list) are dropped before queueing.
- **Context budget.** Every payload is measured with `estimateTokens()`. When it exceeds `maxInputTokens` (default 6k), it is truncated: DOM → ARIA snapshot, console → last 20 lines, network → only 4xx/5xx.
- **Warm-up.** When a run starts with an Ollama profile, a `keep_alive` request without a completion is sent in parallel with discovery so the model is in memory by the time it is needed. `keep_alive` is an Ollama API feature, so other local profiles (LM Studio, llama.cpp, vLLM) get no such request: when calibration is due, the calibration completion serves as their warm-up, otherwise warm-up is skipped. Cloud providers need no warm-up; a due calibration is sent as its own request, after consent. When calibration is due, the calibration completion rides on the warm-up request and is debited as one call.
- **Redaction.** Every payload passes through the redactor (§11.1) before it leaves the process, and streamed model output passes through it before it is emitted as `llm_token` events. Redaction is always on, for local and cloud providers alike. The provider gate redacts prompt text once more as the request leaves (above), so a payload built without the run redactor is still masked.
- **Accounting.** Every call is written to `ai_runs`: purpose, profile, model, prompt hash, input/output tokens, latency, parse success. Only requests that were actually sent (debited) get a row, and the row is redacted before it is stored. API keys are never part of it.
- **LLM-free fallback.** When the planner's provider cannot be used (no consent, unreachable, refused, unclassified model, calibration or warm-up failing with such an error, or a plan or generation call failing that way before any spec was accepted), the run does not fail: it continues LLM-free with smoke specs only, as in Phase 1. It reports `summary.llm.status = 'unavailable'` with a redacted `message` saying why, on the phase event that ends the LLM work (`planning` `skipped` when preparation failed, `planning` or `generating` `done` when a call failed) and in an error log line. `RunPrompts.confirmLlmFallback(message, remainingMs)` lets a front end decide, after that event: `true` continues without a model; any other answer stops the run, which ends `cancelled` (`partialReason: 'cancelled'`) with the reason in `summary.error`; without the prompt the run continues. Smoke specs keep running while the question is open. The engine exposes the decision as the run option `confirmLlmFallback`: either a function asked with `{ runId, message, remainingMs }`, the message redacted with the run's and the prompts' secrets, or `'answer'`, where the run waits for the front end's `engine.run.llmFallback.answer { runId, proceed }` (renderer exposure; `accepted: false` when the run is not waiting) for at most the run's remaining time before its deadline; without an answer by then it continues without a model and the host is told (`onLlmFallbackTimeout`; the stdio host writes an `engine: warning:` line). The desktop engine host (`verdict engine --stdio`) uses `'answer'`. The CLI's `verdict run` is non-interactive here: it continues with a `verdict: warning:` line; `--no-llm` skips the LLM entirely (`status: 'disabled'`).
- **Compatibility probe.** `pnpm probe:providers` is a manual check of the adapters against real local servers, named by `LMSTUDIO_URL`, `LLAMACPP_URL`, `VLLM_URL` and, optionally, `OLLAMA_URL`. It writes its results as JSON under `scripts/probe-providers/results/`. It is not part of CI, which uses recorded mock servers only.

### 3.6 Progressive results

The UI never sits on a "please wait" screen. Events flow over a typed `RunEvent` bus:

```ts
type RunEvent =
  | { type: 'phase'; phase: RunPhase; status: 'started' | 'done' | 'skipped'; elapsedMs: number; llm?: RunLlmInfo }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'service_status'; service: string; status: 'starting' | 'up' | 'reused' | 'failed'; url?: string }
  | { type: 'page_discovered'; url: string; status: number; errors: number }
  | { type: 'test_started'; testId: string; title: string }
  | { type: 'test_finished'; testId: string; result: TestResultSummary }
  | { type: 'finding'; finding: Finding }
  | { type: 'score_updated'; score: HealthScore }
  | { type: 'llm_token'; callId: string; token: string; purpose?: LlmPurpose }
  | { type: 'run_finished'; summary: RunSummary; partial: boolean };
```

In the desktop app, events go sidecar → Rust shell → renderer: the sidecar sends them as `run.event` JSON-RPC notifications and the shell re-emits them to the main window as the Tauri event `engine://event` (§4.3). The CLI prints them as NDJSON with `--json`. The health score is recomputed after every finished test. `RunLlmInfo` (on `planning` phase events and in `RunSummary.llm`) carries the LLM status (`disabled`, `ready` or `unavailable`), the roles with profile, model and locality, the "Cloud model" flag, a redacted reason when the LLM is not used, debits by purpose and the analysis slots left (§3.2).

Every event is redacted (§11.1) before it is written to `run_events` or fanned out to any subscriber. `llm_token` events are not forwarded token by token: the stream is buffered and flushed through the redactor at line boundaries (or every 256 characters). A hold-back buffer keeps any tail that could still be the start of a pattern match until no pattern can match it any more; a PEM `-----BEGIN … PRIVATE KEY-----` opening is held until its `END` marker or a 16 KB cap, and the held block is then masked as a whole. The same rule applies to service stdout/stderr before lines enter the ring buffer (§4.5).

### 3.7 Speed metrics

At the end of each run, `run_metrics` stores: total duration, per-phase durations, total LLM latency, LLM call count (by purpose), measured tokens/s, calibrated estimate, generated / accepted / executed spec counts, worker count, cache hits and misses. The dashboard shows a line such as "Run took 3m 42s · 6 LLM calls · 23 tests · 4 workers".

---

## 4. Architecture

### 4.1 Repository layout

```
apps/desktop/          Tauri v2 app (ADR-0005)
  src/                 renderer: React, Vite
  src-tauri/           Rust shell: engine_call proxy, method allowlist, sidecar supervisor, capabilities
packages/shared/       Zod schemas and types: engine JSON-RPC contract, TestSpec, Finding, RunEvent, settings
packages/core/         Engine: orchestrator, services, policies, db, ai, analysis, secrets (plain Node, no shell or UI code)
packages/cli/          `verdict` CLI: `engine --stdio` (desktop sidecar, Phase 0), `run` (Phase 1), `mcp` (Phase 4)
fixtures/              Demo apps with seeded, labelled bugs (used by eval and E2E)
eval/                  Evaluation harness (`pnpm eval`)
docs/                  SPEC, PHASES, STATUS, ADRs
```

`packages/core` exposes one entry point:

```ts
interface VerdictEngine {
  run(options: RunOptions, signal: AbortSignal): AsyncIterable<RunEvent>;
  // plus queries: listRuns, getRun, getFindings, getFailureBundle, diffRuns ...
}
function createVerdictEngine(deps: { dataDir: string; logger: Logger; settings: SettingsStore }): VerdictEngine;
```

The desktop sidecar (`verdict engine --stdio`), the CLI and the MCP server are adapters over this engine. All three are the same `packages/cli` binary.

### 4.2 Process diagram (desktop)

```
┌─────────────────────────────────────────────────────────────┐
│ Renderer (React, Vite) in the system webview                 │
│   pages/ Dashboard · RunView · TestDetail · History · Settings│
│   stores/ runStore (events → state) · settingsStore          │
│   engine client (typed from packages/shared contract)        │
└───────────────┬─────────────────────────────────────────────┘
                │ invoke('engine_call', { method, params })
                │ listen('engine://event' | 'engine://status')
┌───────────────▼─────────────────────────────────────────────┐
│ Rust shell (Tauri v2) — src-tauri/                           │
│   engine_call: window + origin check, method allowlist,      │
│                size cap, JSON-RPC envelope + ids              │
│   shell-local: shell.pickFolder (dialog), shell.openExternal │
│   supervisor:  start/restart sidecar, Job Object (Windows),  │
│                process group + PDEATHSIG (Linux)              │
└───────────────┬─────────────────────────────────────────────┘
                │ JSON-RPC 2.0, NDJSON over stdin/stdout
┌───────────────▼─────────────────────────────────────────────┐
│ Sidecar — `verdict engine --stdio` on the bundled Node       │
│   Zod validation of every request → @verdict/core engine     │
└───────────────┬─────────────────────────────────────────────┘
┌───────────────▼─────────────────────────────────────────────┐
│ @verdict/core                                                │
│   orchestrator/   RunOrchestrator (state machine + budgets)  │
│   services/                                                  │
│     project/      ProjectAnalyzer, WorkspaceDetector,        │
│                   RouteExtractor, Fingerprint, OpenApiLocator │
│     process/      LaunchPlanner, AppLauncher, ProcessTree    │
│     browser/      BrowserPool, Crawler, SpecRunner, Evidence,│
│                   VitalsCollector, VisualDiff                 │
│     ai/           AIProvider, OllamaProvider,                │
│                   OpenAICompatibleProvider, AnthropicProvider,│
│                   ProviderProfiles, PromptRegistry,          │
│                   Calibrator, StreamingJsonParser            │
│     testing/      Planner, SpecGenerator, SpecValidator,     │
│                   SmokeSpecFactory, OpenApiSpecFactory       │
│     analysis/     FailureGrouper, KnownFailureCatalog,       │
│                   StackMapper, FailureAnalyzer, FindingCritic,│
│                   Scorer                                      │
│     scanner/      (Phase 5) SAST, SecretScanner, DepAudit    │
│     report/       ReportBuilder (JSON, Markdown, HTML)        │
│     db/           drizzle schema, migrations, repositories   │
│   policy/         PathPolicy, CommandPolicy, NetworkPolicy,  │
│                   OriginSet, SafeHttpClient, TrustStore      │
│   security/       Redactor, SecretStore (OS keyring)          │
└─────────────────────────────────────────────────────────────┘
```

### 4.3 Shell security

The desktop shell is Tauri v2 with the engine in a Node sidecar ([ADR-0005](adr/0005-tauri-shell-node-sidecar.md)). The renderer runs in the system webview without Node; its only way out is one command.

- **One window, one command.** The app has a single window, `main`. The renderer can call exactly one Tauri command, `engine_call(method, params)`, and listen to `engine://event` and `engine://status`. No `shell`, `fs`, `http`, `process`, `dialog` or `opener` plugin is exposed to the renderer; `withGlobalTauri` is off and the asset protocol is disabled. The renderer has **no** access to the filesystem, processes, network or DB.
- **Capabilities.** `engine_call` is registered through the app manifest, so it needs an explicit permission. One capability file grants `allow-engine-call`, `core:event:allow-listen` and `core:event:allow-unlisten` to the `main` window only, with no `remote` URLs; `core:default` is not granted. A Rust test asserts the resolved capability set.
- **Caller validation.** Capabilities say what may be called, not by whom. Before forwarding, `engine_call` checks that the calling webview is `main` and that its current URL has the app's own origin (`http://tauri.localhost` on Windows, `tauri://localhost` on Linux; the Vite dev server origin in development). Anything else is rejected and logged.
- **Method allowlist and envelope.** The shell forwards only methods from an allowlist generated at build time from the engine contract in `packages/shared`. The renderer sends `{ method, params }`; Rust builds the JSON-RPC 2.0 request itself, with an `id` allocated per sidecar instance, keeps a map from `id` to the pending invoke and resolves each invoke from its reply. A frame that cannot be correlated (unparseable, unknown `id`, or an oversized line whose `id` is lost), and the exit of the sidecar, reject **every** outstanding call of that instance. The shell checks only the method and size; it does not interpret engine params.
- **Size caps.** A renderer request over 1 MiB is rejected before it is forwarded to the sidecar. Tauri has already received the invoke body by then, so this cap bounds what reaches the engine, not what the webview can hand to the shell. Sidecar output is read with a bounded NDJSON line reader that stops buffering a line at 8 MiB and discards the rest, so an oversized sidecar message is never buffered whole.
- **Contract and validation.** Every engine method is defined with `defineMethod` in `packages/shared` as `{ params: ZodSchema, result: ZodSchema, exposure }`, where `exposure` is `renderer`, `internal` (engine-only, for example `engine.shutdown` and health checks) or `shell-local` (handled in Rust). Renderer exposure is opt-in: only `renderer` and `shell-local` methods enter the generated allowlist, and a test adds an `internal` method and checks that the allowlist is unchanged. The renderer client and the engine derive their types from this contract, and the engine validates every request with Zod at the core boundary, the same code path the CLI and MCP front ends use.
- **Shell-local methods.** `shell.pickFolder` opens the native folder picker (dialog plugin, Rust side) and returns the chosen path; `shell.openExternal` opens `https:` URLs only, after a confirmation (opener plugin, Rust side). `shell.probeAuthorisation.confirm` and `shell.run.startWithProbes` are also handled by the shell, never by the sidecar: a native confirmation dialog names the exact loopback origins and effects, and only an explicit Authorise sends the internal engine grant/start method. Engine-only `engine.run.startWithProbes` and `engine.run.probeAuthorisation.confirm` are not in the renderer allowlist. Report sharing follows the same pattern: `engine.runs.share` is engine-only, and the renderer calls `shell.runs.share { runId, chooseFolder? }`, for which the shell uses the folder it remembers from the last successful share (in its own state file in the app data folder, never in the renderer) or, with `chooseFolder` or when none is remembered, opens the native folder picker, then sends `engine.runs.share` with that folder itself; `shell.runs.shareFolder` returns the remembered folder for display. The renderer therefore cannot name a destination. The renderer may only decline an in-run question through the decline-only answer method; it cannot grant probe authority. Shell-local params never reach the Zod validator, so Rust validates them itself (serde with unknown fields denied and explicit checks) before a plugin or engine method is invoked.
- **Navigation and windows.** The webview's navigation handler refuses every URL outside the app's own origin; new-window requests are denied; no remote URL is ever loaded. Permission requests from the webview (camera, microphone, geolocation, notifications) are denied.
- **CSP.** Set in `tauri.conf.json` (`app.security.csp`); Tauri adds hashes for its own scripts. Production: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src ipc: http://ipc.localhost; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`. `connect-src` allows only Tauri's IPC endpoint, which keeps the renderer off the network; all data, including screenshots, arrives through `engine_call`. Development relaxes only `script-src`/`connect-src` to the Vite dev server origin for hot reload. `dangerousDisableAssetCspModification` stays off.
- **Release builds.** Devtools are disabled. Release builds pass no debugging flag to the webview and remove `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` from their environment before the webview is created; only the E2E build enables a remote-debugging port (ADR-0005). WebView2 also reads additional arguments from administrator-set registry policy; that is a machine-administrator boundary outside the app's control, and an administrator who sets it can open a debugging port. The shell makes no network connections of its own (no updater).
- `dangerouslySetInnerHTML` is forbidden; ARIA/DOM snapshots are shown in `<pre>` with escaping.

### 4.4 Policy layer (the agent's own safety)

These policies govern what **Verdict itself** reads, spawns and connects to. They are not a sandbox for the project's own processes (§1.1, §4.8).

- **`PathPolicy`** is the only way `packages/core` reads project files. The workspace root is canonicalised once with `fs.realpath.native` when the workspace is trusted or attached.
  - `PathPolicy.open(input)`: resolve the candidate against the root, canonicalise it with `fs.realpath.native` (which also yields the on-disk case, so no blanket case folding is applied), and reject it unless the canonical path equals the root or starts with `root + sep`. Then **open** the file (`O_RDONLY`, plus `O_NOFOLLOW` on Linux), `fstat` the opened handle and compare `dev` + `ino` with a `stat` of the canonical path. On mismatch (the path was swapped for a link between check and open) the handle is closed and the read is refused. All reads use the verified handle, never the pathname again. Node has no `openat`-style API, so a parent-directory swap timed between these calls is mitigated, not eliminated; Verdict only reads, never writes, through this path.
  - Comparison of canonical paths is exact (ordinal). Because both sides come from `realpath`, this is correct for case-insensitive volumes and for Windows directories with per-directory case sensitivity enabled.
  - Writes into the workspace do not exist in Verdict; patches are only applied in memory (§8.5).
- **`CommandPolicy`** only spawns allowlisted commands, and only for a trusted workspace (§4.8):
  - Verbs: `npm | pnpm | yarn | bun` × `install | run <script> | start | dev`. Phase 5 adds one fixed, opt-in command: `<pm> audit --json` (§11.3).
  - `prepareAudit({pm, cwd})` prepares only that fixed audit command, without a script or confirmation argument.
  - **Executable resolution.** The package manager is resolved to an absolute path **outside the workspace** at startup: Verdict walks `PATH` itself, skips every entry that is inside the workspace root (including any `node_modules/.bin`), skips relative entries and the current directory, and on Windows considers only `.cmd`/`.exe` from `PATHEXT`. The resolved path is shown in the launch plan. A bare name is never passed to `spawn`. The chosen executable and JS entry point are canonicalised with `realpath` and refused if they land inside the workspace; a link swapped after this check is a residual race that is mitigated, not eliminated.
  - **Script names** must exist in the relevant `package.json`, match `^[A-Za-z0-9_:][\w:.-]{0,99}$` (so they cannot start with `-` and be read as an option, and contain no shell metacharacter).
  - The script body is read and shown to the user as information. Scanning it is **not** a security boundary: a plain `node server.js` can do anything. Bodies containing `rm`, `curl`, `sudo`, `|`, `;` or `&&` are highlighted in the confirmation, nothing more.
  - Windows command-line serialization for `.cmd` shims is specified in §4.5.
- **`OriginSet`** — every run is bound to a set of verified origins (`scheme://host:port`, scheme `http` or `https`):
  - Managed: the origins of the services in the launch plan whose listener Verdict started, or whose reuse was identified or confirmed (§3.4).
  - Attach: the origin of the attach URL, after the user confirmed it; additional origins (for example a separate API port) must be added explicitly.
  - Hosts are normalised (lowercase, IDNA, IPv6 brackets) and the port is explicit (default 80/443 filled in). `0.0.0.0` and `::` are bind addresses, never destinations: a dev server that reports `0.0.0.0:5173` becomes `http://localhost:5173`. Loopback alone is **not** an authorisation boundary: `localhost:5432` of another application is not in the set just because it is local.
- **`NetworkPolicy`** (browser side):
  - Every navigation target from a spec is resolved with `new URL(path, entryOrigin)` and the **resolved** origin is compared with `OriginSet`. `goto.path` must start with `/` and must not start with `//` or `/\` (network-path references), and may not contain `\`, control characters or a scheme.
  - `context.route('**/*')` aborts requests into the app from origins outside `OriginSet` and requests whose resolved origin is neither in `OriginSet` nor the user's network allowlist. Navigations stop at the first redirect hop; `gotoFollowingRedirects` re-issues each checked hop as a fresh navigation, while navigations initiated by the page stop at that first hop. Cross-origin documents are never committed under an `OriginSet` URL. External allowlisted hops are bodyless GET/HEAD requests and forward only `accept*`, cache validators, `range`, `origin`, `user-agent`, `sec-fetch-*`, `sec-ch-ua*`, and `referer` reduced to its origin. Blocked CDN or font requests do not fail a test; blocked `document`, `xhr` and `fetch` requests become warnings.
  - Service workers are blocked twice: the context uses `serviceWorkers: 'block'` and service-worker script requests are aborted, because service-worker requests bypass `context.route()`.
  - WebSockets are governed with `context.routeWebSocket('**/*', …)`: connections to an origin in `OriginSet` (with `ws`/`wss` mapped to `http`/`https`) are passed through with `connectToServer()`, all others are closed.
  - Host pinning (loopback attach, §4.6): a pinned host name is mapped to its verified address in the browser's resolver (`--host-resolver-rules`), which covers the browser's own connections such as WebSockets. Requests the route handler fetches itself would otherwise be resolved again in Node, so every hop to a pinned name connects to the pinned address with the name in `Host`; the context's cookies for the name are sent with it and the cookies it sets are stored under the name. A DNS change after the check cannot move crawl traffic.
  - The `blocked_requests` log keeps URLs and redirect targets without credentials, redacted as a whole and only then capped at 2 048 characters, so a secret cut by the cap leaves no prefix behind. Full redirect targets stay in memory only, for `gotoFollowingRedirects`.
  - Credentials (`storageState`, filled passwords) are used only on origins in `OriginSet`. Cookies are not port-scoped, so an allowlisted origin outside `OriginSet` is never contacted by the browser: the route handler fetches it through a separate credential-free request context and fulfils the request with that response. Every fulfilled document carries `Content-Security-Policy: worker-src 'none'`, because shared-worker requests bypass request interception. Playwright answers CORS preflights itself, so the application's preflight decision is not observed. An allowlisted document on the app host can read the app's non-HttpOnly cookies because cookies are not port-scoped.
- **`SafeHttpClient`** is the only HTTP client in `packages/core` (source maps §8.3, OpenAPI §9.4, health checks §4.5, LLM provider §3.5). For every hop, including each redirect (redirects are followed manually, at most 3):
  - the URL's origin must be in the caller's allowed set (`OriginSet`, or the provider profile's origin; a cloud provider's origin only with its consent, §4.8);
  - the host is resolved once and the **connected** address is checked (loopback-only callers, including local provider profiles, refuse a non-loopback address, which also defeats DNS rebinding of `*.localhost`-style names);
  - response size (default 10 MB; source maps 20 MB), total time (default 10 s; provider calls use the deadline-derived timeouts in §3.5) and decompressed size are capped; bodies are streamed and aborted at the cap.
  An ESLint rule forbids `fetch`, `http.request`, `https.request` and `undici` imports elsewhere in `packages/core`.
- Probe clients opt into manual redirects (a 3xx and its `Location` are returned without contacting the destination), a `Cookie` request header, and a method allowlist. Their `NetworkPolicy` uses `loopbackOnly`, a `requestGuard`, a dispatch gate and `followRedirects: false`; POST is restricted to registered login/logout form actions. Peer addresses are checked after connection, and the dedicated probe browser has a scope-only resolver. In policed contexts, speculation rules are neutralised in response headers/documents and dynamic insertion paths are guarded.
- **Out of scope.** The project's own processes (dev servers, the user's backend, scripts they spawn) make whatever network connections they like. Verdict does not restrict their egress, and does not claim to.
- **Prompt injection.** Content from the project (README, comments, HTML, page text, logs) is sent to the LLM inside `<untrusted_project_content>` tags. The system prompt states that this content is data, not instructions. Nothing the LLM produces is ever used directly as a command, path or URL: it always goes through a policy.

### 4.5 Process handling on Windows and Linux

- **Executables.** The package manager is an absolute path resolved outside the workspace (§4.4). Where the manager ships a real executable or a JavaScript entry point (`bun.exe`; `npm-cli.js` / `pnpm.cjs` next to the resolved shim), Verdict spawns `node` (absolute path, resolved the same way) or the executable directly with an argument array and `shell: false`. Only when nothing but a `.cmd` shim exists does it go through `cmd.exe`.
- **Windows `.cmd` shims.** Since Node 18.20.2 / 20.12.2, `.cmd` and `.bat` files cannot be spawned with `shell: false`. Verdict never uses `shell: true`. `cmd.exe /d /s /c` still invokes a shell (`/d` only disables AutoRun, `/s` only changes quote stripping), so the command line is serialised exactly:
  - `cmd.exe` is `%SystemRoot%\System32\cmd.exe` (absolute; `ComSpec` is not trusted).
  - `spawn(cmdExe, ['/d', '/s', '/c', line], { windowsVerbatimArguments: true, shell: false })`, with `line = '"' + inner + '"'`, so `/s` strips exactly the outer pair of quotes.
  - `inner` joins tokens with single spaces: the shim path in double quotes, then the fixed verb (`install`, `run`, `start`, `audit --json`) and, for `run`, the script name. Only the shim path may contain spaces; it may not contain `"`, `%`, `!`, `^`, `&`, `|`, `<`, `>`, `(`, `)` or control characters, otherwise the launch is refused with a clear message. The verb and script name match the `CommandPolicy` patterns, which exclude every `cmd.exe` metacharacter, so they are never quoted or escaped.
  - Required unit tests: a shim path with spaces (`C:\Program Files\nodejs\npm.cmd`), a shim path containing `&` and `%` (refused), script names `-v`, `--prefix=x`, `a&b`, `a|b`, `a%PATH%b`, `a^b` (all refused), and a workspace containing `node_modules\.bin\npm.cmd` and a project-local `npm.cmd` on `PATH` (never chosen).
- Launch environment: `BROWSER=none` (stops tools such as create-react-app from opening a browser), `FORCE_COLOR=0`, and `NODE_OPTIONS=--enable-source-maps` appended to any existing value (so server stack traces point to source files when maps exist, §8.3).
- The launch inherits the user's environment without Verdict's own `VERDICT_*` variables (the test credentials the CLI reads, and anything Verdict injects), compared case-insensitively. Every other variable is kept, provider key variables included: the launched app is the user's own trusted project (§4.8) and would see them when run by hand. API keys and test credentials Verdict loads from the keyring are never put into any environment (§11.1).
- **Process supervision** ([ADR-0004](adr/0004-process-supervision.md)). The engine's guarantee, in every front end, is scoped to processes Verdict started and the descendants it observed; Node has no built-in Windows Job Object or cgroup API, and Verdict does not promise more than it can check. In the desktop app, sidecar supervision (below) adds OS-level containment on top.
  - Listener ownership includes the address family and the owner process's start time; PID or port number alone is not sufficient to establish ownership. Ownership starts at creation: every spawned PID is recorded with its start time. While the run is active, a `ProcessTracker` samples the descendant tree every 500 ms (Windows: `Win32_Process` parent links via a single long-lived PowerShell/CIM query; Linux: `/proc/<pid>/stat` parent and process group) and adds every new descendant with its start time to the owned set. A descendant stays owned after its parent exits. Ports that owned PIDs listen on are recorded as owned ports.
  - Cancel and teardown: Windows `taskkill /pid <pid> /T /F` for each owned root, then `taskkill /F` for every still-alive owned PID (re-parented descendants are not reached by `/T`). Linux: children start with `detached: true` in their own process group; cancel sends `SIGTERM` to every owned process group, then `SIGKILL` to the groups and to every remaining owned PID after 1.5 s. PID reuse: direct children are signalled through their `ChildProcess` handle; any other PID or process group is signalled only if its start time (for a group, the leader's) is re-read immediately before signalling and matches the recorded one. A PID whose identity cannot be established is never signalled and is reported as a possible survivor.
  - Verification: after teardown, each owned PID is checked independently (alive **and** same start time, so a reused PID is not mistaken for a survivor) and each owned port must be free. Survivors are reported as a `warn` event with PID and command line, never silently ignored. Teardown runs against a deadline from the orchestrator (what is left of the cancel budget, or of the run deadline): when it passes, teardown returns instead of blocking, with every owned process not yet verified gone reported as unverifiable and every owned port not verified free reported as busy. `verdict run` exits only after the engine reports the run done, that is after teardown finished or its deadline passed.
  - Attached services and reused listeners (§3.4) are never owned and never killed.
  - Limits: a descendant that starts and detaches between two samples can be missed by the tracker. In the desktop app on Windows the sidecar's Job Object catches it when the engine or the app exits; on Linux the shell catches it only if it stayed in the sidecar's process group (see the Linux limits below). For CLI and MCP runs, an owned cgroup (Linux) and a Job Object helper (Windows) are the follow-up (ADR-0004).
- **Sidecar supervision (desktop)** ([ADR-0005](adr/0005-tauri-shell-node-sidecar.md)). The Rust shell owns the sidecar process (the CLI's `engine --stdio` command on the bundled Node) and contains what it starts, as far as each OS allows:
  - Start and restart: the sidecar starts with the app. If it exits unexpectedly, the active run is marked failed, the renderer receives `engine://status`, and the shell restarts it with back-off; after 3 crashes within 60 s it stops and shows the error with the sidecar's stderr tail.
  - Shutdown: on app close the shell sends `engine.shutdown` (the engine cancels runs and tears down owned processes as above), waits up to 5 s, then applies the containment below.
  - Launch: the shell runs `<bundled-node> <absolute-cli-entry> engine --stdio` with piped stdio, both paths resolved from the app's install and resource directories; it never relies on a `verdict` command on the host `PATH` (ADR-0005).
  - Windows: each sidecar instance runs in its own Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and no breakaway. The job is unnamed and its handle is non-inheritable and held only by the shell; the sidecar is created suspended with an explicit handle-inheritance list that contains only its three stdio pipe ends, so no process in the job holds a copy of the job handle and the job closes when the shell's handle does. The suspended sidecar is assigned to the job and then resumed, so every descendant (package manager, dev servers, bundler workers, Playwright's Chromium) is in the job; if assignment fails, the suspended process is terminated and start-up reports the error. If the app exits or is killed, the OS terminates the whole job; if the sidecar crashes, the shell terminates its job before starting the next instance.
  - Linux: the sidecar is spawned from a supervisor thread that lives as long as the app (`PR_SET_PDEATHSIG` fires when the parent *thread* exits). The shell records its PID before spawning; in the child, before `exec`, it moves into a new process group, sets `prctl(PR_SET_PDEATHSIG, SIGKILL)`, and then exits if `getppid()` no longer matches the recorded PID (the shell died before the signal was armed). When the sidecar exits or the shutdown wait expires, the shell observes the exit without reaping it (`waitid` with `WNOWAIT`), kills the sidecar's process group, then reaps it, so the group ID cannot have been reused. The shell kills only that group: it is not a subreaper and never sweeps other descendants, so webview helpers and applications opened through `shell.openExternal` are never touched.
  - Linux limits: processes that left the sidecar's process group (project services run in their own groups, as above) are stopped by the engine's teardown while the engine is alive, not by the shell; after a sidecar crash they can survive. If the shell exits without cleanup (`SIGKILL`, crash), `PR_SET_PDEATHSIG` kills only the sidecar, so any descendant, even one in its group, can survive. A delegated per-instance cgroup is the follow-up (ADR-0004).
  - Attached services, and reused listeners that the sidecar did not start, are not its descendants and are never affected.
- Port detection: stdout regex (`localhost:\d+`, `Local:`, `listening on`), then confirmation that an owned PID listens on that port. Health checks target `127.0.0.1` or `[::1]` explicitly according to the listener address family, while the published service origin remains `localhost`. A health check through `SafeHttpClient` GETs the service's `healthUrl` (default `/`) and accepts any status below 500 within the timeout. A listener that is not owned goes through the reuse rules in §3.4.
- Each service has an stdout/stderr ring buffer of the last 200 lines; lines are redacted (§11.1) before they enter the buffer.

### 4.6 Launch modes

```ts
type RunTarget =
  | { kind: 'managed'; projectPath: string }
  | { kind: 'attach'; url: string; projectPath?: string };
```

**Managed (multi-service).** `WorkspaceDetector` reads `pnpm-workspace.yaml`, `package.json#workspaces` and `turbo.json`, and looks for root scripts that use `concurrently`, `npm-run-all` or `turbo`.

- If the root `dev` script directly starts all services, that single command is the launch plan; a script that only fans out to workspace packages that each have their own `dev` or `start` script yields a multi-service plan.
- Otherwise each workspace package with a `dev` or `start` script and a web or server framework dependency becomes a service. Each service records `{ name, cwd, command, expectedPort?, healthUrl }`. Expected ports are derived from command flags, script environment defaults, configuration files, `.env` values and server source, in that order of evidence before framework defaults; the source used for each expected port is recorded.
- The service that serves HTML is the crawl entry point.

The resulting `LaunchPlan` (including the resolved package manager path, §4.4) is shown to the user, can be edited, and is persisted per project. Managed launch requires a trusted workspace (§4.8). All services start in parallel; each reports `service_status`. A failed backend does not block the frontend crawl, and its stderr tail becomes evidence. The origins of the started services form the run's `OriginSet` (§4.4).

**Attach.** The user supplies a URL of an app that is already running. Attach mode runs nothing from the project and works for untrusted folders. Discovery of a project folder is optional: with a folder, route extraction, OpenAPI lookup and source-map resolution still work (read-only, through `PathPolicy`); without one, Verdict tests the URL only. The attach URL's origin, confirmed by the user, is the run's `OriginSet`. By default the URL must be loopback. A loopback host name must resolve to loopback addresses only and is pinned to the first of them that accepts a connection on the attach port (the first address if none does); the browser and the network policy then connect to that address only (§4.4). A non-loopback URL requires an explicit setting plus confirmation for each run. Active requests beyond browsing need separate authorisation for an attached service: OpenAPI calls need an approved operation set (§9.4), and security probes (Phase 6) need per-run probe authorisation and never run against non-loopback targets.

**Probe scope.** Managed origins are eligible without another prompt when this run started and verified their listener. Attached and reused origins require explicit authorisation for this run; a managed origin known to proxy to a non-loopback upstream is treated as attached. Probe grants and declines are run-scoped and never stored. A refusal before start records the decline; no probe request is sent.

### 4.7 RunOrchestrator state machine

```
IDLE → DISCOVERING → STARTING_APP → CRAWLING → PLANNING → GENERATING
     → RUNNING → ANALYZING → [ADAPTING → RUNNING]* → SCANNING → PROBING → REPORTING → DONE
     (any state) → CANCELLED | FAILED
```

- `STARTING_APP` is `skipped` in attach mode.
- `CRAWLING` and `PLANNING` overlap: the plan call is sent once the crawler has finished its first 5 pages **or** the crawl has completed, whichever comes first, and crawling continues.
- `GENERATING` and `RUNNING` overlap through streaming generation (§3.5).
- Smoke specs do not wait for `RUNNING`; they execute as pages are discovered. Together with `service_status` events this is how first diagnostic results appear within 30 s on a warm project (§3.1).
- For runs that scan, the SAST worker starts just after `DISCOVERING`; `SCANNING` follows `ADAPTING` and runs even if the app did not start. Header rules are then `not_run` (`app_not_started`). Quick has no `SCANNING` phase and reports scanner `not_run` (`quick_mode`).
- SAST is read-only and also runs for attach runs with a project folder, including untrusted folders; attach without a project folder reports `not_run` (`no_project_folder`). A deadline or cancellation marks scanning incomplete; already computed findings remain in the report and security is `n/a`.
- Deep decides eligible origins and completes or withdraws pending authorisation questions before emitting the `probing/started` phase event. Late answers cannot change the frozen decisions. A listener that changed after the managed service started is revalidated; if it is no longer owned by this run, it is treated as reused and requires authorisation.
- Every transition is written to `runs.phase` and `run_events`, so after a crash it is visible where the run was.

### 4.8 Trust model

**Workspace trust.** Installing dependencies runs their lifecycle scripts (`preinstall`, `postinstall`, …), and starting the app runs arbitrary project code. Neither can be made safe by inspecting script names or bodies. Before Verdict installs or launches anything from a folder, the folder must be **trusted**, like an editor's trusted-folder prompt:

- The prompt names the canonical folder path, states that "install and launch run this project's code with your privileges; Verdict does not sandbox it", and shows the launch plan with resolved commands.
- Trust is stored per canonical path in `workspace_trust` (§6) and can be revoked in Settings. A trusted folder whose `package.json` scripts or lockfile hash changed since trust was granted shows the changed scripts again before the next install or launch.
- An untrusted folder can only be used in attach mode and for read-only analysis (route extraction, OpenAPI lookup, source maps).
- CLI: `verdict run <path>` refuses managed launch for an untrusted folder unless `--trust-workspace` is given; in a TTY it asks. `--yes` approves highlighted risky scripts and non-loopback attach confirmation only; it never implies workspace trust or approval to reuse an unidentified listener (which requires `--reuse-unidentified service=<name>|port=<n>`, repeatable, one listener per value, §3.4). OpenAPI operations of attached or reused services are approved with `--approve-openapi "GET /path"` (repeatable) or `--approve-openapi-all-parameterless` (§9.4); neither flag is implied by `--yes`.

**What Verdict contains, and what it does not.** `CommandPolicy` limits what Verdict spawns, `PathPolicy` what Verdict reads, `NetworkPolicy` and `SafeHttpClient` where Verdict's browser and HTTP clients connect. The user's app and its dependencies run unrestricted, as they would in a terminal. Verdict makes no claim about their filesystem, credential or network access.

**Grants for non-interactive front ends (MCP).** The MCP server (`verdict mcp`, Phase 4) is driven by a client that may itself be steered by untrusted content, so authority never comes from tool arguments:

- Authorised workspace roots and attachable origins come only from the server's launch configuration (`verdict mcp --root <dir> … --origin <url> …`) or the MCP client's configured roots, intersected with Verdict's own trust store. A path or URL argument outside the grants is refused.
- `get_findings`, `get_failure_bundle` and run listings are scoped by root **and** origin: a managed run is visible only if its project is inside a granted root; an attach run only if its attach origins are granted, and its source evidence (source excerpts, mapped file locations, patches) only if its project folder is also inside a granted root. An attach run without such a folder exposes browser-side evidence only. An unknown or foreign run ID returns "not found", the same answer as for a missing run.
- Managed launch, dependency install and active probes require host-mediated approval through the MCP elicitation mechanism (the user confirms in the client). If the client offers no approval channel, these operations are refused (fail closed); attach-mode runs against granted origins remain possible.
- OpenAPI operation approval (§9.4) is never requested over MCP: the server never waits for it, so operations of an attached or reused service that have no stored approval are skipped.

**Cloud provider consent.** Local profiles (loopback base URL and a model that runs locally, §3.5) need no consent; custom loopback endpoints are user-trusted (§3.5). A cloud provider (any other base URL, or a cloud-backed model served through a local Ollama) is used only after a one-time explicit consent, asked the first time a profile with that origin is selected, tested or asked for its model list. One rule applies throughout: **no request of any kind** (model listing, connection test, calibration, generation, analysis) reaches a cloud origin before a stored consent for that exact origin.

- The dialog names the provider origin and states what leaves the machine: "Prompts sent to <origin> contain redacted excerpts of your source code, ARIA snapshots and text of your app's pages, console and server logs, and a summary of the project. Redaction is best effort (§11.1). Your API key is sent only to this origin."
- The consent is stored with the exact origin (`scheme://host:port`); changing the base URL, or a profile that resolves to another origin, asks again and clears the profile's key binding (§3.5). Consents can be revoked in Settings; revoking one stops all use of that origin.
- While any role uses a cloud provider, the Dashboard and RunView show a persistent "Cloud model" badge with the provider name, in a warning colour, and the run record stores which profiles were used.
- Redaction is always on and cannot be disabled for cloud providers.
- Consent is enforced per request, not per session: the provider gate (§3.5) checks the stored consents for every request it sends, retries included, so a revoke takes effect on the next request. In a run, a role whose cloud origin has no consent is refused before its API key is even looked up. Where a model runs is never assumed: an Ollama model is sent nothing until its name or the server's model list has classified it as local or cloud (§3.5), so a remote-backed alias cannot receive a prompt, a warm-up or a calibration before Ollama's cloud consent.
- CLI: a cloud profile is refused unless `--allow-cloud-provider <origin>` names its exact origin (in a TTY it asks). MCP: cloud profiles are used only if allowed in the server's launch configuration; tool arguments cannot grant it.
- CLI probes: `verdict run --mode deep --attach <url> --allow-probes <origin>` accepts repeatable loopback origins; malformed or non-loopback values exit with code 2. Uncovered attached/reused origins prompt in a TTY and otherwise are declined; `--yes` does not grant probe authority.
- MCP probes: only the launch flag `verdict mcp --allow-probes <origin>` grants probe authority. MCP elicitation may gate a Deep run, but its answer never authorises probes; tool arguments cannot inject a grant.
- Managed Deep runs in desktop and CLI need no extra probe prompt when the run owns the verified listener. Desktop attached/reused grants pass through the native shell confirmation dialog described in §4.3. Grants are never remembered for a later run.

### 4.9 Trust and consent history

Every trust, consent and approval decision is appended to `consent_history` (§6): workspace trust granted or revoked, cloud provider consent granted or revoked, audit consent granted or revoked, MCP elicitation approvals (managed launch, Deep run, highlighted script, reuse of an unidentified listener; approved or declined) and probe authorisations for a run (granted or declined). Each entry records the time, the kind, the decision, its target (canonical folder, origin, or both for audit consent), the MCP action and the run id when there is one. Entries never contain an API key, a credential, a script body or a prompt.

The history is append-only: entries are never updated or deleted by the app (a database trigger refuses it), and deleting a run leaves its entries. It is a record, not a source of authority: grants are still read from their own stores, and run-scoped probe grants are never reused (§4.6). Settings shows it read-only, newest first, filterable by kind (`engine.consentHistory.list`, paged with a cursor, at most 200 entries per page). Decisions made by the CLI and MCP front ends are recorded too, including an MCP refusal made because the client offers no approval channel; one-process CLI decisions (a terminal answer about a highlighted script or a reused listener, and `--allow-cloud-provider` / `--allow-audit-registry` session consents) grant nothing beyond that process and are not recorded. Recording never weakens a decision: a grant whose entry cannot be written is not granted, while a revocation, a decline or an answer already acted on stands and the failed append is reported as a process warning.

---

## 5. TestSpec DSL (the only thing the LLM produces)

The LLM never writes Playwright code. It produces this ([ADR-0003](adr/0003-testspec-dsl.md)):

```ts
import { z } from 'zod';

// Playwright's ARIA role union, kept in sync with `Parameters<Page['getByRole']>[0]`
const AriaRoleSchema = z.enum([/* 'button', 'link', 'textbox', 'checkbox', 'heading', ... */]);

const LocatorSchema = z.discriminatedUnion('by', [
  z.object({ by: z.literal('role'),        role: AriaRoleSchema, name: z.string().max(120).optional() }),
  z.object({ by: z.literal('label'),       text: z.string().max(120) }),
  z.object({ by: z.literal('placeholder'), text: z.string().max(120) }),
  z.object({ by: z.literal('text'),        text: z.string().max(120) }),
  z.object({ by: z.literal('testid'),      id: z.string().max(120) }),
]);
// No CSS or XPath selectors: brittle, and an injection surface.

// URL patterns use the small grammar in §5.1, e.g. "/orders/*" or "/search?q=shoes".
// Regular expressions and glob libraries are not used anywhere in the DSL; matching is linear time.
const UrlPatternSchema = z.string().min(1).max(200).refine(isValidUrlPattern);   // §5.1

// Relative path on the app origin. Network-path references ("//host/..."), backslashes,
// control characters and schemes are rejected; the resolved origin is checked again by NetworkPolicy (§4.4).
const AppPathSchema = z.string().max(300).regex(/^\/(?![\/\\])[^\\\s\x00-\x1f]*$/);

const StepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('goto'),            path: AppPathSchema }),
  z.object({ action: z.literal('click'),           target: LocatorSchema }),
  z.object({ action: z.literal('fill'),            target: LocatorSchema, value: z.string().max(200) }),
  z.object({ action: z.literal('select'),          target: LocatorSchema, value: z.string().max(200) }),
  z.object({ action: z.literal('press'),           key: z.enum(['Enter', 'Escape', 'Tab']) }),
  z.object({ action: z.literal('wait_for_url'),    pattern: UrlPatternSchema }),
  z.object({ action: z.literal('expect_visible'),  target: LocatorSchema }),
  z.object({ action: z.literal('expect_text'),     target: LocatorSchema, text: z.string().max(200) }),
  z.object({ action: z.literal('expect_url'),      pattern: UrlPatternSchema }),
  // Observation assertions. They evaluate what the context-level listeners recorded since the test
  // started (installed before the first navigation), optionally extended by an observation window.
  z.object({ action: z.literal('expect_document_status'), min: z.number().int().min(100).max(599).default(200),
                                                           max: z.number().int().min(100).max(599).default(299) }),
  z.object({ action: z.literal('expect_no_page_errors'),    windowMs: z.number().int().min(0).max(5000).default(0) }),
  z.object({ action: z.literal('expect_no_console_errors'), windowMs: z.number().int().min(0).max(5000).default(0) }),
  z.object({ action: z.literal('expect_no_server_errors'),  windowMs: z.number().int().min(0).max(5000).default(0) }), // no 5xx response from an OriginSet origin
  z.object({ action: z.literal('expect_response'), urlPattern: UrlPatternSchema, status: z.number().int().min(100).max(599) }),
  // Produced only by OpenApiSpecFactory (§9.4), never accepted from the LLM:
  z.object({ action: z.literal('api_get'),         path: AppPathSchema, expectStatus: z.number().int(), schemaRef: z.string().max(200).optional() }),
]);

// Shared domain enums live in packages/shared and are reused by the DB schema (§6).
const SpecOriginSchema = z.enum(['smoke', 'openapi', 'llm', 'adaptive']);   // provenance only, never changes

const TestSpecSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{3,80}$/),   // readable name, unique per project; identity is the DB id (§6)
  title: z.string().max(120),
  category: z.enum(['smoke', 'auth', 'navigation', 'form', 'crud', 'checkout', 'api', 'a11y', 'custom']),
  priority: z.enum(['p0', 'p1', 'p2']),
  requiresAuth: z.boolean(),
  steps: z.array(StepSchema).min(1).max(20),
  origin: SpecOriginSchema,
});

// The LLM-facing schema omits `api_get` and `origin`; both are set by Verdict.
// Whether a spec is kept for regression is lifecycle (`test_specs.status`, §6), not provenance.
```

### 5.1 URL pattern grammar

A pattern is matched against the request URL's `pathname`, optionally followed by its `search`. The grammar is deliberately small so that matching is a single left-to-right pass:

```
pattern  = path [ "?" query ]
path     = "/" [ segment *( "/" segment ) ] [ "/**" ]
segment  = 1*pchar | "*"            ; "*" matches exactly one non-empty segment
query    = *qchar                   ; compared literally, byte for byte
pchar    = any printable ASCII except "/", "?", "#", "*", "\", space
```

- `*` stands for a whole segment only (`/orders/*` matches `/orders/42`, not `/orders/42/items` and not `/orders/`). Partial wildcards such as `/a*b` are invalid.
- A trailing `/**` matches zero or more remaining segments and may appear only at the end.
- Without `?`, the query string of the candidate is ignored. With `?`, the candidate's `search` (without the leading `?`) must equal the pattern's query exactly; `?` has no wildcard meaning.
- Matching splits both sides on `/` and compares segment by segment, so it runs in `O(len(pattern) + len(candidate))`. Patterns are limited to 200 characters and 32 segments; candidates longer than 2 048 characters do not match.
- Unit tests cover the grammar, the limits (a 33-segment or 201-character pattern is rejected) and a worst-case timing test on valid input: the patterns of 32 `*` segments and of 31 `*` segments plus a trailing `/**`, each against a 2 048-character candidate of 1 024 one-character segments, complete in under 1 ms on CI.

### 5.2 SpecRunner

- Every step has `actionTimeoutMs` (default 5 s); every test has `testTimeoutMs` (default 30 s).
- From Phase 2 the runner executes every DSL step and assertion of a spec (§5), smoke and generated specs alike. A locator that no longer matches fails the step; healing it is Phase 3 (§9.2).
- **Listeners first.** When a test's context is created, and before its first `goto`, the runner installs `page.on('pageerror')`, `page.on('console')`, `page.on('response')` and `page.on('requestfailed')`. It records the main-document response of every navigation (`goto` returns it; client-side navigations without a document request keep the last one). `expect_response` waits up to `actionTimeoutMs` for a matching OriginSet response. `expect_response` and the `expect_no_*` assertions evaluate these records, so a response that arrived before the assertion step is not missed. The two-second smoke observation window starts at the page's last `load` and is shared by consecutive observation assertions; when nothing has loaded, it starts with the first assertion.
- An `ActionHistory` entry is recorded before and after every step: `t, action, target, ok, durationMs`.
- **Locator fingerprint.** When a step with a locator succeeds in a passing test, the runner records a fingerprint of the element it resolved: ARIA role, accessible name, `data-testid`, associated label text, placeholder, input `type`/`name`, and the nearest heading or landmark text. Fingerprints are stored against the passing result, its spec revision and the step index in `locator_fingerprints` (§6), never by updating the immutable revision, and used only by self-heal (§9.2).
- On failure it captures: screenshot (password inputs masked, §11.1), `locator('body').ariaSnapshot()` (YAML, smaller and more readable for an LLM than DOM), the last 20 console lines, page errors with their stacks, HTTP error responses (status ≥ 400, with the first 300 characters of the body), transport failures, the URL, and the service stderr tails. Each is a separate evidence kind (§6), so a completed 500 response is never confused with a connection failure and an uncaught exception never with a `console.error` line.
- **Flaky retry** and **self-heal** are described in §9.1 and §9.2.
- `SpecExporter` converts a `TestSpec` to a `.spec.ts` file for users who want it in their own repo (Phase 4).

---

## 6. Data model (drizzle)

```
projects        id, path (canonical), name, fingerprint, analysis_json, launch_plan_json, created_at, last_run_at
workspace_trust id, canonical_path, scripts_hash, lockfile_hash, trusted_at, revoked_at?
runs            id, project_id, target_json, origins_json, mode, status, phase, started_at, finished_at, partial,
                 score_json, metrics_json, scanner_json
run_events      id, run_id, ts, type, payload_json            (payload redacted before insert)
pages           id, run_id, url, document_status, page_errors, console_errors, http_error_responses,
                transport_failures, axe_status('ok'|'failed'|'skipped'), axe_violations, lcp_ms, cls, ttfb_ms,
                screenshot_path
test_specs      id, project_id, slug, origin, status('active'|'kept'|'retired'), current_revision_id,
                created_run_id, healed_count, pending_heal_json          UNIQUE(project_id, slug)
spec_revisions  id, spec_id, revision, spec_json, reason('created'|'heal_approved'|'edited'),
                created_run_id, created_at                               UNIQUE(spec_id, revision); never updated
locator_fingerprints id, spec_revision_id, result_id, step_index, fingerprint_json, created_at   (passing results only)
test_results    id, run_id, spec_revision_id, status('passed'|'failed'|'flaky'|'skipped'|'timeout'), attempts,
                duration_ms, failed_step_index, error_message, action_history_json, healed, heal_json?
evidence        id, run_id, owner_kind('result'|'page'|'finding'), owner_id,
                kind('screenshot'|'aria_snapshot'|'console'|'page_error'|'http_response'|'transport_failure'|
                     'stderr'|'stack'|'visual_diff'), path_or_json
visual_baselines id, project_id, page_path, viewport, image_path, approved_run_id?, created_at
findings        id, run_id, result_id?, page_id?, source('runner'|'catalog'|'llm'|'visual'|'scanner'|'probe'),
                severity, confidence, category, title, observations_json, hypothesis, recommendation,
                reproduction_steps_json, patch_diff?, patch_status, files_json, critic_json, group_key,
                rule_id?, target?, verification?                          (required for scanner and probe findings)
ai_runs         id, run_id, purpose, profile_id, provider_origin, model, prompt_hash, input_tokens, output_tokens,
                usage_reported, latency_ms, tokens_per_sec, parse_ok, retry_of?                  (never API keys)
calibration     id, profile_id, model, machine_id, tokens_per_sec, estimated, measured_at
settings        key, value_json      (provider profiles and cloud consents without keys; keys live in the OS keyring, §11.1)
consent_history id, at, kind, decision, path?, origin?, action?, run_id?    (append-only, §4.9; never secrets)
```

- **Shared enums.** Every enum column (spec origin, spec status, result status, evidence kind, finding source, severity, category, patch status) is defined once as a Zod enum in `packages/shared` and used by both the drizzle schema and the API schemas. Each persisted domain type has an explicit row mapper (`toRow` / `fromRow`) in `db/mappers/`, and a round-trip test per type (domain → row → domain is identity).
- **Provenance vs. lifecycle.** `origin` records who produced a spec and never changes; `status` records whether it is kept for regression. Keeping an `llm` spec sets `status = 'kept'` and leaves `origin = 'llm'`.
- **Finding sources.** `runner` is used for findings the runner produces itself (a flaky result, §9.1); `visual` findings are owned by a page (`page_id`) and have no `result_id`. A finding has at least one of `result_id`, `page_id`, or neither for run-level scanner findings. Scanner and probe findings persist their `rule_id` and a canonical `target` (workspace-relative path with `/` separators, or URL reduced to origin + pathname), which are the deduplication keys of the security score (§7).
- Phase 5 scanner findings use category `security` and persist `verification` as `deterministic`, `llm_confirmed`, `llm_rejected` or `unverified`; run scan status is stored in `runs.scanner_json`.
- Probe findings use category `security`, source `probe`, and rule ids `probe.errors.stack-trace`, `probe.xss.reflected`, `probe.redirect.open`, `probe.idor.id-manipulation`, `probe.auth.session-after-logout` and `probe.auth.no-rate-limit`. Targets are structural URLs; IDOR targets template identifiers as `{id}`. Their redacted request/response exchanges are `http_response` evidence owned by the finding. IDOR neighbour evidence contains structure and ownership proof only, never another user's field values. The probe summary is stored at `runs.scanner_json.probes`; migration `0006_probing_phase` adds `probing` to the run phase constraint.
- The read-only SAST walk is capped at 10,000 files and 64 MB total; files over 1 MB and `.env*` files are skipped. A file or byte cap makes SAST and scanning incomplete. Test files receive only the private-key and provider-token rules. Matched secret values enter the run redactor before findings, events or prompts are built, and finding text never contains them.
- Rule ids are `secrets.private-key`, `secrets.provider-token`, `secrets.high-entropy-literal`, `code.eval-non-literal`, `sql.string-concat`, `exec.child-process-non-literal`, `xss.dangerously-set-inner-html` and `cors.wildcard-with-credentials`. Header rules are `headers.missing-csp` (medium), `headers.missing-x-content-type-options`, `headers.missing-frame-protection`, `headers.missing-referrer-policy` and `headers.missing-hsts` (low; HTTPS only). Dependency advisories use rule id `deps.advisory:<id>` and target `<lockfile>#<package>`.
- **Spec identity and revisions.** A spec's identity is its DB `id`; `slug` is a readable name unique within a project, so two projects can both have `login-works`. Every change to a spec's steps (an approved heal, a manual edit) creates a new immutable `spec_revisions` row and moves `current_revision_id`. `test_results` reference the revision that was executed, so history shows what a past run really ran, even after later heals.
- **Evidence ownership.** Evidence belongs to a result, a page or a finding (`owner_kind` + `owner_id`), and always to a run. A page-level visual diff is owned by the page; observations of an LLM finding cite evidence of its result.
- **Evidence is served only from its run folder.** An evidence file is read back (`engine.evidence.read`, the ARIA snapshot sent to analysis) only if the stored path resolves to itself below the canonical `<dataDir>/runs/<runId>/` folder of the run that owns the row: no link, junction or redirected component, the opened handle must be the regular file that was checked, and reads are size-capped. Anything else is reported as missing or outside its run folder, never followed.
- **History guards (migration `0003_history_guards`).** SQL triggers keep what results executed and matched: `spec_revisions` rows are immutable (only `created_run_id` may become `NULL` once its run is deleted), cannot be replaced by `INSERT OR REPLACE`, and are deleted only with their spec and only when no result of a retained run executed them; `locator_fingerprints` rows are never updated or replaced and are deleted only together with their result. Deleting a run or a whole project still works.

Screenshots and large snapshots live on disk under `<dataDir>/runs/<runId>/`. The DB stores only paths. Deleting a run deletes its folder and its rows. Approved visual baselines are **not** stored in run folders: on approval the PNG is copied to `<dataDir>/baselines/<projectId>/<baselineId>.png`, so deleting the approving run (`approved_run_id` is then set to null) keeps the baseline intact. `ai_runs` stores hashes and counters, never raw prompts. All text written to any table or evidence file has passed the redactor (§11.1).

Round-trip tests (persist, reload, export to JSON) cover at least: a flaky finding, a page-level visual diff finding with its diff image, and an LLM finding with observations, reproduction steps and a patch.

---

## 7. Health score

All sub-scores are in `[0, 1]` or `n/a`. A sub-score without enough data is `n/a`, never a fake 100.

```
w(p0) = 1.0, w(p1) = 0.6, w(p2) = 0.3

executed   = tests whose final status is passed, flaky, failed or timeout
             (each test counted once, by its final status after retry; skipped is not executed)

functional = Σ_{passed or flaky} w(priority)  /  Σ_{executed} w(priority)
             capped at 0.5 if any p0 test is failed or timeout
             n/a if fewer than 3 tests were executed

stability  = 1 − (pagesWithPageError + testsTimedOut + flakyTests) / (pagesCrawled + testsExecuted)
             n/a if pagesCrawled + testsExecuted = 0

a11y       = 1 − min(1, 0.15 × criticalViolations + 0.05 × seriousViolations)
             violations counted as unique (ruleId, page) pairs over pages whose axe scan succeeded
             (pages.axe_status = 'ok'); n/a if no axe scan succeeded
Quick mode reports accessibility findings per page for serious and critical axe violations, mapping critical to high severity and serious to medium severity.

security   = 1 − min(1, 0.4 × critical + 0.2 × high + 0.05 × medium + 0.01 × low)     (from Phase 5)
              counts are unique (findings.rule_id, findings.target) category `security` scanner and probe findings that survived verification
             (deterministic, or LLM-verified with confidence ≥ 0.8); it is a penalty sum with no denominator,
             because a project has no meaningful "number of possible vulnerabilities"
              n/a if the scanner did not run or did not complete (Quick mode, deadline, cancellation, error)
              partial when probes are incomplete; incomplete probes keep completed findings, while `not_run` probes do not affect the score

overall    = weighted mean of the available sub-scores with re-normalised weights
             base weights: functional 0.5, stability 0.3, a11y 0.2
             with security (Phase 5): functional 0.4, stability 0.25, a11y 0.15, security 0.2
             re-normalisation: weights of n/a sub-scores are dropped and the rest divided by their sum
             n/a if functional is n/a
```

Quick keeps the three base weights and does not include a security sub-score. Probe findings that survive verification count with scanner findings. Incomplete probes mark the security breakdown partial (and keep the findings already gathered); probes that did not run do not lower the score or mark it partial.

**p0 cap.** p0 tests cover the flows the app exists for (log in, check out, save). Without the cap, many passing low-priority tests can outweigh a broken critical flow: four passing p2 tests and one failed p0 give `1.2 / 2.2 ≈ 0.545`. With the cap, any failed p0 keeps `functional` at or below 0.5, whatever the mix.

Web Vitals are shown but are **not** part of the score: dev-server numbers do not represent production.

The formula lives in exactly one place (`analysis/Scorer.ts`) and is locked by unit tests. They include at least:

- zero tests executed → `functional` and `overall` n/a
- four p2 passed + one p0 failed → `functional = 0.5` (cap applies; uncapped value 0.545)
- one p0 passed + two p2 failed → `functional = 1.0 / 1.6 = 0.625` (no cap)
- a flaky test counts as passed for `functional` and once in `stability`; a skipped test changes neither
- pages with `axe_status = 'failed'` are excluded; all scans failed → `a11y` n/a
- re-normalisation: functional 0.8, stability 0.6, a11y n/a → `overall = (0.5 × 0.8 + 0.3 × 0.6) / 0.8 = 0.725`
- Phase 5: the four-weight case, security n/a when the scanner did not complete, and one critical + two high findings → `security = 0.2`, and the same score after the run is persisted and reloaded

---

## 8. Failure analysis and the failure bundle

### 8.1 Pipeline

```
failed results
   → FailureGrouper      group_key = hash(failedStepAction + normalisedErrorMessage + urlPath)
   → KnownFailureCatalog  deterministic diagnosis; matched groups never reach the LLM
   → StackMapper          stack traces → file:line:column via source maps, or "unknown"
   → FailureAnalyzer      one LLM call per remaining group, while the run's call counter allows (§3.2)
   → FindingCritic        deterministic checks, confidence adjustment, patch verification
   → findings + bundle
```

Server errors are grouped per failing endpoint, not by error message: when a result's evidence holds 5xx responses, its group key is `server_error` + the endpoint (`METHOD` + path, numeric, hex and UUID segments replaced by `:id`). A result whose step failed on several endpoints joins one group per endpoint; each group's copy keeps only the responses of its own endpoint, and the step's server-error summary (`"<n> server errors: 500 <url> (x2), ..."`) is rewritten to name only those responses, so each finding describes its endpoint and not the others'.

### 8.2 Known-failure catalog

`analysis/known-failures/` holds hand-written, unit-tested rules:

```ts
interface KnownFailureRule {
  id: string;                       // 'econnrefused-backend', 'hydration-mismatch', ...
  source: 'console' | 'page_error' | 'http_response' | 'transport_failure' | 'stderr';
  match: string | RegExp;           // authored by us and covered by tests; never from the LLM or the project
  category: FindingCategory;
  severity: Severity;
  title: string;
  rootCause: string;                // template; may interpolate captured groups
  recommendation: string;
  tags: string[];                   // framework tags for note retrieval
}
```

Initial set: backend not reachable (`ECONNREFUSED`, `fetch failed`), port already in use (`EADDRINUSE`), hydration mismatch (React/Next.js), CORS rejection, missing environment variable (`undefined` config access, framework-specific messages), chunk or asset 404 after a rebuild, database connection failures (Postgres, MySQL, SQLite, Mongo patterns), unhandled promise rejection on the server, 401/403 on an API the page needs, mixed content.

A matched group becomes a finding with `source: 'catalog'` and confidence 0.9 and causes **zero** `analyze_failure` calls (planning and generation calls of the same run are unaffected). Unmatched groups go to the LLM, together with short framework notes selected by tag overlap between the detected stack and the error (lexical retrieval; no embeddings).

### 8.3 Stack mapping

- **Browser.** Playwright page errors (and console messages that carry a stack) contain frames with bundle URLs. `StackMapper` fetches the referenced script and its `sourceMappingURL` only through `SafeHttpClient` (§4.4): the script URL and the resolved map URL must both be in the run's `OriginSet`, every redirect is re-checked, a map is capped at 20 MB and 10 s, `data:` maps at 5 MB decoded, and at most 20 maps are fetched per run. Decoding runs with a 2 s time budget per map. Frames are mapped with `@jridgewell/trace-mapping`; frames whose source resolves outside the workspace (through `PathPolicy`) are dropped.
- **Server.** An HTTP 500 is a completed response; by itself it carries no server stack. A server location is only available when the service logs the exception to stderr. Services start with `--enable-source-maps`, which makes Node translate such logged stacks to source positions **if** source maps exist (TypeScript or bundled servers) — it cannot create a location for code that logs nothing. `StackMapper` correlates a 5xx response with stderr stack traces logged by the owning service within ±2 s of the response and parses their frames from the ring buffer. Each response is correlated by its **own** time: its `http_response` evidence item carries `at`, the epoch-ms time the browser received it, and only when that is missing is the failing step's window used. The owning service is the one that answered on the response's origin, plus the upstreams it is declared to proxy to (`proxiesTo` in the project configuration). Among the owner's stacks in the window, one whose logged request line names the same method and path wins (confidence 0.9, 0.75 if several match); a stack naming another request belongs to that request; otherwise an unlabelled stack is used heuristically (0.6 when it is the only one in the window, 0.35 when it is one of several). A stack of any other service of the run counts only through a request line with the same method and path (an undeclared proxy, such as a dev server forwarding `/api`), at the request-line confidence multiplied by 0.8; unlabelled stacks of other services never qualify. The observation records which correlation was used.
- **Result.** Each mapped frame is stored as a structured observation `{ file, line, column, source: 'browser' | 'server', evidenceId }` (evidence kind `stack`). An opaque 500 (no correlated stack, or a stack that cannot be mapped) yields location `unknown`; the finding is still reported, with `affectedFiles` empty unless the LLM proposes files that survive the critic.
- Mapped locations go through `PathPolicy`. They are the primary candidates for `affectedFiles`; the analyzer receives the relevant function (±40 lines) around each location instead of whole files.

### 8.4 LLM finding schema

```ts
const ObservationSchema = z.object({
  text: z.string().max(300),
  evidenceIds: z.array(z.string()).min(1).max(5),   // must reference evidence present in the bundle
});

const FindingSchema = z.object({
  title: z.string().max(100),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  confidence: z.number().min(0).max(1),
  category: z.enum(['functional', 'backend', 'frontend', 'auth', 'data', 'config', 'flaky', 'a11y', 'visual']),
  observations: z.array(ObservationSchema).min(1).max(8),   // facts, each tied to evidence
  hypothesis: z.string().max(600),                          // the root-cause claim, kept separate from facts
  affectedFiles: z.array(z.string()).max(5),                // verified by PathPolicy; unknown files are dropped
  recommendation: z.string().max(600),
  patch: z.string().max(3000).optional(),                   // unified diff; never applied automatically
  reproductionSteps: z.array(z.string().max(200)).max(10),  // stored in findings.reproduction_steps_json
});
```

Persistence: `observations` → `observations_json`, `affectedFiles` → `files_json` (after the critic), `patch` → `patch_diff`, `reproductionSteps` → `reproduction_steps_json`; `source = 'llm'`. The mapper and its round-trip test live with the other mappers (§6).

Analyzer context (token-budgeted): failing step plus the 2 previous steps, error message, ARIA snapshot (truncated), console tail, failed requests (status + first 300 chars of the body), mapped stack frames, and ±40 lines around each mapped location. Every evidence item in the context has a stable ID such as `console#3` or `net#1`.

### 8.5 FindingCritic (deterministic verification)

After the LLM answers, and without another LLM call:

1. **Files.** Each `affectedFiles` entry must resolve through `PathPolicy.open` (§4.4) and exist; otherwise it is dropped. The verified files are read once through their verified handles; these contents are what the patch is checked against.
2. **Observations.** Each observation must cite at least one evidence ID that exists in the bundle; otherwise it is dropped.
3. **Patch.** The diff is parsed with `diff.parsePatch` into per-file patches. For every file patch, each header path must first be portable and workspace-relative **as written**, checked before any resolution: no absolute path, drive letter, backslash, or empty, `.` or `..` component (otherwise `unsafe_path`). Both header paths (`---` and `+++`, with `a/`/`b/` prefixes stripped) must then resolve through `PathPolicy` to the **same** verified file from step 1. Creations, deletions, renames, copies, binary patches and `/dev/null` headers are rejected, also when only a git extended header line (`rename from`, `similarity index`, `copy from`, `new file mode`, `deleted file mode`, `GIT binary patch`, `Binary files ... differ`) announces them. Then each file patch is applied **in memory** with `diff.applyPatch` to that file's verified contents (strict context, no fuzz), and `critic_json` records per file whether all hunks matched. The overall result is stored as `patch_status: 'applies' | 'does_not_apply' | 'rejected' | 'none'`: `applies` only if every file patch applied, `rejected` if any header path failed verification. "Applies" means the hunks match the current files, not that the fix is correct, and the UI says so.
4. **Confidence.** Confidence is capped at 0.5 if no observation survived, reduced by 0.2 if the patch does not apply or was rejected, and reduced by 0.1 if every affected file was dropped. A rejected patch is not shown, only the reason.

The check results are stored in `critic_json` and shown in the bundle.

### 8.6 Bundle UI

Screenshot on the left, step timeline (✓✓✓✗) on the right. Below them, tabs:

- **Observations** (each with links to its evidence)
- **Hypothesis**
- **Recommendation**
- **Patch** (diff view, `patch_status` badge, "Copy patch")
- **Evidence**

---

## 9. Reliability features

### 9.1 Flaky retry

A failed test is retried **once** in a fresh `BrowserContext`. If the retry passes, the result is `flaky` (`attempts: 2`) and a finding with `source: 'runner'`, category `flaky` and low severity is created; it is owned by the result. A retry uses no LLM call. A flaky test counts as passed for `functional` but lowers `stability` (§7).

An interrupted retry never loses the first failure. Attempt 1 is handed to the orchestrator as soon as it completes (`RetryHooks.onFirstAttempt`), before the retry starts. If the retry does not finish (the run is stopped or its budget ends during it, the retry is skipped or throws), the result is attempt 1's failure with its evidence, marked `retryInterrupted`, never `skipped`.

### 9.2 Self-heal with approval

Healing needs something that survived the change. A renamed button cannot be found again by its old name, and a broad text match can pick a different control and report a false pass. Healing therefore works from the most recent passing fingerprint for the executed revision and step (`locator_fingerprints`, §5.2, §6), or, for a revision that has not passed yet, the most recent one of its predecessor for an unchanged step; never from the failing locator alone.

If a locator matches nothing, the runner builds candidates from the fingerprint's **independent** identifiers, in this order: `data-testid`, associated label, `input` `name`, placeholder, and the old accessible name. A candidate is accepted only if all of the following hold:

- it resolves to **exactly one** element on the page;
- that element is semantically compatible: same ARIA role as the fingerprint (and same input `type` for inputs);
- it agrees with the fingerprint on at least one identifier other than the one that changed (for example the same test id, or the same label and nearby heading).

Identifiers are matched by digest, never by display text: identifiers are compared as `sha256:` digests of their full normalised text, and a fingerprint keeps that digest (`digests`) for any identifier cut at the 120-character cap, so a cut text still matches exactly. An identifier the redactor changed is recorded there as `null` and never matches (a secret is never hashed into the store). A fingerprint recorded before digests existed does not match on a text that may be lossy (cut or containing a redaction marker). Every visible, role-compatible candidate on the page is examined: a page with more than 200 of them (`MAX_HEAL_CANDIDATES`), or a candidate whose fingerprint cannot be read, refuses the heal rather than judging a partial scan.

If no candidate qualifies, or two candidates resolve to different elements, nothing is healed: the step fails as usual and the result carries a "locator update needed" note with the fingerprint and the ARIA snapshot.

If a candidate qualifies:

- The result is marked `healed: true` with `heal_json` (old locator, new locator, matched identifiers) and the test continues.
- For `llm` or `adaptive` specs created in the same run, the healed locator becomes a new spec revision directly.
- For **kept** specs, the change is stored in `pending_heal_json` and shown to the user. On approval it becomes a new immutable revision (§6). Until then, every run reports "passed with heal", because a changed button label can itself be the regression.

### 9.3 Web Vitals

`VitalsCollector` injects a `PerformanceObserver` with `addInitScript` and collects LCP and CLS, plus TTFB from navigation timing, for each crawled page. After `load` it waits 1 s for things to settle. Values are stored in `pages` and shown as indicative only ("dev server").

### 9.4 OpenAPI smoke

`OpenApiLocator` looks for `openapi.{json,yaml,yml}` or `swagger.{json,yaml}` in the workspace (through `PathPolicy`). On the running app it probes `/openapi.json`, `/swagger.json`, `/api-docs` and `/v3/api-docs` through `SafeHttpClient`, on origins in the run's `OriginSet` only. Fetching the document from these fixed paths is allowed for attached services too; it is what builds the approval checklist below. Only the operations need approval. Discovery and `api_get` requests do not follow redirects: a redirect status is the result, and the redirect target is never contacted.

**Parsing limits.** A document from the running app or the workspace is untrusted input:

- External `$ref` resolution is **off**: `swagger-parser` is configured with `resolve: { external: false }`, so neither files nor URLs are fetched. A workspace document that uses relative file references can be enabled per project; each referenced file must then pass `PathPolicy`, and URL references stay disabled.
- Limits: document ≤ 5 MB, ≤ 2 000 operations, `$ref` depth ≤ 32, ≤ 200 `api_get` specs per run, and schema compilation plus validation with `ajv` (`allErrors: false`) bounded to 2 s per response; a response body is read up to 1 MB.
- Server URLs from the document's `servers` field are ignored. Every request goes to the service origin the document came from (or, for a workspace document, the API service origin of the launch plan), and only if that origin is in `OriginSet`.

**Operations.** For every **GET** operation whose required parameters can be filled from `example` or `default` values, `OpenApiSpecFactory` emits an `api_get` spec. The spec expects a documented 2xx status and validates the body against the response schema with `ajv`. Non-GET methods are never called. GET can still have side effects in a poorly designed API, so:

- managed launch of a trusted workspace: all eligible GET operations run;
- attached or reused services: the user first approves the operation set (a checklist of method + path, all unchecked by default except paths without parameters); only approved operations run, and the approval is stored per project and origin.
- The DSL's `api_get` step has no origin field, so the binding lives in `schemaRef = "<origin>#/paths/<path>/get/responses/<code>"`. The runner reads origin and operation from it before every execution, and slug and step identity include the origin, so the same operation on another origin is a separate spec.
- **Approval flow.** For an attached or reused service without a stored approval, the run sends the checklist on its event stream (a `log` event carrying `openapiApproval`) while the browser tests keep running, and the answer arrives through `engine.run.openapiApproval.answer`. Answered keys outside the pending checklist are rejected. If nothing answers (the question is withdrawn once nothing else is pending), nothing is called and the next run asks again. The CLI prompts in a TTY and otherwise uses the flags of §4.8; MCP skips (§4.8). The answer is stored per project and origin in `openapi_approvals`.
- **Settings may only revoke.** `engine.openapi.approvals.set` can shrink an existing approval to a subset, and `clear` forgets the origin; neither can add an operation. The checklist pre-checks only parameterless operations.
- Each `api_get` spec is bound to the service origin it was generated for. Before every execution, including retries and regression runs of kept specs (§3.4), the runner checks that this origin is in the current run's `OriginSet` and, for an attached or reused service, that the operation is still in the current approval; otherwise the spec is `skipped` with the reason.

### 9.5 Visual regression

For kept pages, a PNG screenshot is taken at a fixed viewport with `animations: 'disabled'` and `caret: 'hide'`, and compared with `pixelmatch` (threshold 0.1) against the approved baseline in `visual_baselines`.

- More than 1 % changed pixels gives a `visual` finding (low); more than 10 % gives medium. The finding is owned by the page (`page_id`), and the diff image is evidence of kind `visual_diff` owned by the same page (§6).
- A **kept page** is a crawled page whose path and query equal the first `goto` of a spec that was `kept` when the run started. Its screenshot is taken after RUNNING.
- A size mismatch against the baseline counts as 100 % changed (medium); the diff is drawn on both images padded to the larger size.
- The first baseline is created automatically only when no baseline row exists for the project, page path and viewport (1280x720 by default); a missing image file under an existing row is a problem, not a new baseline. Baselines are append-only rows; the newest row is active, and approval (`engine.visual.approve`) needs the candidate image persisted by that run.
- Baselines are created on the first run of a page and replaced only after user approval. An approved image is copied to `<dataDir>/baselines/<projectId>/`, outside the run folder, so it survives deletion of the run that produced it.
- Evidence screenshots stay JPEG; baselines are PNG because lossy compression breaks pixel diffs.

### 9.6 Spec export and CLI exit codes

`verdict export <runId> | --latest --out <dir>` writes one Playwright `.spec.ts` per spec plus `playwright.config.ts`, with the base URL taken from the run's web entry origin. Rules:

- Fill values written as `${NAME}` are typed literally, as the runner does; the exported file never reads an environment variable chosen by a spec. Credentials are read only under Verdict's own names: the login form of an `auth` spec uses `VERDICT_TEST_USERNAME` and `VERDICT_TEST_PASSWORD`, and other detectable credential literals use `VERDICT_<SLUG>_FILL_<step>`.
- A spec with an `api_get` step that carries a `schemaRef` is **refused**: the schema is not part of the spec, and a status-only check would pass a body that violates it. Refused specs are printed as skipped; exit code 2 when nothing could be exported.

`verdict run` exit codes: **0** clean; **1** a failed or timed-out test of priority at or above `--fail-on` (`p0`, the default, or `p1`); **2** startup or crawl failure (including a startup-partial run), database open failure, refusal or malformed arguments (an invalid `--fail-on` included); **130** cancelled.

---

### 9.7 Security probes

Deep mode runs bounded active probes against eligible loopback origins after `SCANNING`. Scope is the intersection of the run's `OriginSet`, verified loopback destinations and this run's authorisations (§4.6, §4.7). Requests carry `User-Agent: Verdict-Probe/<version>` and `X-Verdict-Probe: <probe-id>`. The checks are deterministic; probe findings are not sent for LLM verification.

| Probe | Rule id | Severity | Detection | Cap |
|---|---|---:|---|---:|
| Verbose errors | `probe.errors.stack-trace` | medium | A response body contains a recognised stack-trace pattern. | 12 |
| Reflected XSS marker | `probe.xss.reflected` | high | An HTML response contains Verdict's unique custom-element marker unescaped. | 16 |
| Open redirect | `probe.redirect.open` | medium | A 3xx `Location` resolves to `verdict-probe.invalid`; the redirect is not followed. | 16 |
| IDOR id manipulation | `probe.idor.id-manipulation` | high | An anonymously refused record and a same-shape neighbouring record reveal another owner. Without an ownership signal it is shown as unverified and not scored. | 24 |
| Session after logout | `probe.auth.session-after-logout` | high | A protected page still returns authenticated content using the pre-logout session after logout. | 24 |
| Login rate limit | `probe.auth.no-rate-limit` | medium | Twenty synthetic failed logins show no limiting signal and the last attempt behaves like the first. | 21 (one login-page navigation plus 20 attempts) |

All origins share a cap of 150 requests, with one request in flight. A request or browser action times out after 5 s; response bodies are capped at 1 MiB and heuristic inspection at 64 KB. A check also observes its per-probe cap in the table. Methods are GET and HEAD, with POST only to registered login/logout form actions; API POST, PUT, PATCH and DELETE are refused. Open redirects are inspected manually and never followed. Parameter probes, IDOR candidates and authentication checks skip URLs whose path, parameter names or values indicate a state-changing action.

Each finding owns up to three redacted `http_response` exchanges (at most 2 KiB each); observations cite their evidence. IDOR neighbour exchanges retain response structure, owner-field name and ownership proof only. An origin outside the run set, a non-loopback peer, a decline, or an unanswered attached/reused prompt is not probed. The six results can be `completed`, `not_run` or `incomplete`; not-run reasons include `no_targets`, `no_credentials`, `no_login_page`, `login_failed`, `no_logout`, `budget`, `deadline`, `cancelled`, `not_authorised` and `non_loopback`. A failed probe login, transport failure, check error, deadline or cancellation makes probes incomplete; findings already reported remain. Incomplete probes make security partial, while not-run probes have no scoring effect.

### 9.8 Report sharing

A run can be shared as a read-only redacted report for people without Verdict (`engine.runs.share`; CLI `verdict export <runId> | --latest --share --out <dir>`). In the desktop app the destination is chosen by the shell, not the renderer: the folder picked in the native picker, remembered by the shell for the next share (§4.3, `shell.runs.share`). The engine creates a new folder `verdict-report-<runId>` (with a numeric suffix if it exists) inside an existing destination folder and writes two files; it never overwrites a file and leaves nothing partial on failure:

- `report.json`: format `verdict.report`, version 1. It is the run export of §6 (redacted again on build) without the `evidence` list and without screenshot file names; findings keep their observation text, and their evidence ids point at nothing in the bundle.
- `report.html`: one self-contained static page rendered from the same data (run summary and timings, health score and sub-scores, test results, findings, pages): no script, no external resource, a restrictive `Content-Security-Policy`, every value HTML-escaped.

A shared report never contains raw logs, stderr, console output, HTTP exchanges, screenshots, ARIA snapshots or other evidence files, nor local absolute paths, API keys or test credentials. The destination is resolved through `PathPolicy` and must be reached without a link or junction. The result names the folder and each file with its size.

---

## 10. UI

Simple, dark theme by default, one accent colour. Pages:

- **Dashboard:**
  - project picker (last 5 projects) or "Attach to URL"
  - workspace trust prompt the first time a folder is used for managed launch (§4.8)
  - mode picker (Quick / Standard / Deep) with calibrated time and test estimates
  - `[Run Verdict]`
  - provider status per role (green or red dot + profile and model name), and the "Cloud model" badge when a role uses a cloud provider (§4.8)
- **RunView:**
  - phase progress bar with elapsed time and budget on top; the "Cloud model" badge while a cloud provider is in use
  - per-role badges (planner and analyzer: profile, model, locality), the model calls used so far and the analysis slots left, from `RunLlmInfo` (§3.6)
  - when the run's model provider cannot be used (§3.5), a dialog with the redacted reason and two choices, sent as the answer the engine waits for (`engine.run.llmFallback.answer`): "Continue without a model" (`proceed: true`; the run goes on with smoke tests only) and "Stop" (`proceed: false`; the run ends `cancelled` with the reason). If the engine no longer waits for the answer, "Stop" cancels the run through `engine.run.cancel`
  - service status chips
  - live log (`RunEvent` stream) on the left, live test table in the middle
  - health score ring and finding counters on the right
  - Cancel button
- **Security probes:** Deep-only Probe phase segment; per-origin and per-check summary with authorisation outcomes, requests, caps and reasons; Security source filter and probe badges/rule chips; a finding-owned request/response evidence viewer; and a partial health note if probes do not finish
- **Probe authorisation:** Deep attach gets a pre-run prompt; attached or reused origins discovered during a run get an in-run prompt. The prompt lists scope, methods, synthetic login attempts, request cap and this-run-only authorisation. Desktop grants require the native shell confirmation dialog; the renderer can decline only.
- **Dashboard and history:** Deep mode explains when probes will run; Dashboard can start an attached Deep run. Run history and detail retain the per-origin and per-probe summary.
- **TestDetail:** failure bundle (§8.6). Passed tests show the step timeline and duration. Pending heals and visual baseline changes are approved here.
- **History:** run list; select two runs to see a diff (new failures / fixed / still failing / newly flaky). A finished run can be shared as a read-only report (§9.8): pick a folder, then the written files are listed with their sizes.
- **First run:** before the Dashboard, the prerequisite check and browser download with progress, cancel and retry (§1.2); without Node the screen explains that only attach runs are possible and lets the user continue.
- **Settings:**
  - provider profiles (§3.5): the built-in profiles (Ollama, LM Studio, OpenAI, Anthropic, Google Gemini, Groq, OpenRouter, Custom OpenAI-compatible) with pre-filled base URL; custom profiles can be added. Each profile shows "local", "cloud" or, for a custom loopback endpoint, "user-trusted endpoint"; an Ollama cloud-backed model is shown as "cloud"
  - API key entry for cloud profiles: a password field that writes to the OS keyring and never displays the stored key again (only "key stored" and `[Replace]`/`[Remove]`), with one line under it: "Needs an API key from the provider's developer platform. ChatGPT Plus, Claude Pro and similar subscriptions are not API keys." If no keyring is available, the key is kept for the session only and the UI says so
  - per role: `planner` profile + model and `analyzer` profile + model, each picker filled from the profile's model list; selecting a cloud profile for the first time shows the cloud provider consent (§4.8); `[Test connection]`, `[Recalibrate]`. `[Recalibrate]` sends a single inference call: it runs under its own `LlmCallBudget` of 1, so no fallback retry is sent, and it uses the persisted Ollama model classifications (§3.5) and the provider service's redactor, which masks every loaded key
  - cloud consents (list by origin, revoke)
  - worker count, network allowlist
  - test credentials (email/password), stored in the OS keyring through `SecretStore`. If no keyring is available (on Linux, no running Secret Service), credentials are kept in memory for the session only and the UI says so; they are never written to disk
  - trusted workspaces (list, revoke) and dependency audit opt-in (§11.3)
  - trust and consent history: a read-only list, newest first, filterable by kind (§4.9)
  - prerequisites: host tools and browser status with `[Check again]` and the browser download (§1.2)
  - launch plan editor for the current project

A Quick run must be possible without touching any setting.

---

## 11. Security and privacy

### 11.1 Redaction

`security/Redactor` exists from Phase 1. It is applied at the point where data is **produced**, before persistence and before event fan-out, because an export filter cannot remove a secret that is already on disk or already streamed. Sinks:

- every LLM payload, and streamed model output before it becomes `llm_token` events (§3.6); the provider gate redacts the prompt text of each provider request again as it is sent, with the run's current redactor plus the key bound to that profile (§3.5)
- provider error text: a provider's error body or in-stream error is never copied into a message at all (§3.5), and errors from Settings actions are redacted with the loaded keys before they are returned to the renderer
- the reason a run continues without the LLM (`summary.llm.message`, the `confirmLlmFallback` request)
- every `RunEvent` before it is written to `run_events` or emitted to the renderer, the CLI NDJSON stream or the MCP server
- service stdout and stderr lines before they enter the ring buffer (§4.5)
- console messages, page errors, HTTP response bodies and request URLs stored as evidence
- ARIA snapshots before they are written to disk
- `ai_runs` metadata and pino log lines
- finding text (observations, hypothesis, recommendation, reproduction steps, patch) before persistence
- exported reports (JSON, Markdown, HTML), as a second pass

Each field is redacted **as a whole** before it is truncated or chunked, so a cut cannot leave half a secret unmasked; streamed text is handled with the hold-back buffer described in §3.6.

**Screenshots.** Text in images cannot be redacted reliably. Every screenshot (evidence and visual baselines) is taken with Playwright's `mask` option covering `input[type=password]`, inputs with `autocomplete` containing `password`, `cc-` or `one-time-code`, and any element marked `data-verdict-mask`. A step that just filled a stored credential also masks the filled field. Screenshots of pages outside `OriginSet` are never taken.

Pattern set (adapted from common secret formats):

- PEM private keys
- provider tokens (`sk-…`, `gh[pousr]_…`, `AKIA…`, `xox[abp]-…`)
- JWTs
- passwords in connection URIs (`scheme://user:pass@`)
- `Bearer` headers
- `api_key` / `password` / `secret` / `token` key-value literals

Dynamic set:

- every value of length ≥ 8 found in the project's `.env*` files (except `.env.example`)
- the stored test credentials
- every provider API key, added as soon as it is loaded from the keyring or the environment

These values are masked literally. Redaction runs before truncation, so partial secrets are never left behind. Unit tests cover each pattern, the dynamic set, each sink above, a secret split across two stream chunks, and a multiline PEM key streamed in small chunks.

Redaction is defence in depth, not a guarantee. The README says so.

**Secret storage.** Test credentials and provider API keys are stored only through `SecretStore` in core, implemented with `@napi-rs/keyring` over the OS keyring (Windows Credential Manager, Linux Secret Service) ([ADR-0001](adr/0001-monorepo-core-package.md)). On Linux, `SecretStore` selects the Secret Service backend explicitly, so the addon cannot silently fall back to kernel keyutils; when the Secret Service is unavailable, secrets are kept in Verdict's own in-memory store for the session only and the UI says so (§10). A test runs on Linux with the Secret Service absent and keyutils available and asserts the session-only state. Secrets are never written to the DB, `settings`, logs, `run_events`, `ai_runs`, evidence or reports, and never cross the engine protocol back to the renderer: the renderer can store, replace or remove a secret, and only learns whether one exists. A provider key is stored with the origin it was entered for, in an entry whose name carries a fresh nonce, and is returned only when that binding still matches the profile's origin (§3.5); `engine.providers.setKey` names the origin the user saw, and the engine refuses it if the profile's origin has changed since. Test credentials are one entry (`test-credentials`) holding username and password together; the AuthBootstrap storage state derived from them is filtered to `OriginSet` origins and written with file mode `0600` (§3.3).

CLI: it never stores test credentials; it reads them from `VERDICT_TEST_USERNAME` and `VERDICT_TEST_PASSWORD` for the current run (§3.3), and a managed launch inherits the environment without any `VERDICT_*` variable (§4.5). For API keys it reads the keyring entries the desktop app wrote, or an environment variable named in the profile (for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`), each bound to its canonical origin (§3.5); keys are never accepted as command-line arguments, which other processes can read.

### 11.2 Invariants (enforced by tests)

- Nothing produced by the LLM is `eval`ed, spawned or used as a filesystem path or navigation target without passing a policy.
- The renderer has no `require`, `process` or `fs` access and no Tauri capability except `engine_call` and event listening; `engine_call` rejects callers other than the `main` window on the app's own origin, methods outside the allowlist and oversized messages (§4.3).
- `packages/core` does not import `@tauri-apps/*`, and uses no HTTP client other than `SafeHttpClient`.
- No API key or test credential appears in the DB, logs, `run_events`, `ai_runs`, evidence, reports or any engine response to the renderer; an API key is sent only to its own provider origin.
- No request of any kind (model listing, connection test, calibration included) reaches a cloud provider origin without a stored consent for that exact origin, and a key is sent only to the origin it is bound to (§3.5, §4.8).
- Nothing is installed or launched from an untrusted workspace (§4.8).
- No request from Verdict's browser or HTTP clients reaches a destination not permitted for that caller: `OriginSet` and the allowlist for the browser and app-facing HTTP, the provider endpoint for LLM calls, and the destinations in §11.3 for the browser download and the consented audit.
- No unredacted seeded secret appears in `run_events`, evidence files, NDJSON output or provider requests.
- Security probes (Phase 6) refuse non-loopback targets and targets without probe authorisation.
- Probe boundary tests independently verify scope checks, SafeHttpClient loopback/method/redirect/cookie opt-ins, NetworkPolicy guards and dispatch gating, probe-browser resolver scope, per-run confirmation, and no requests to linked or redirected decoy origins.

### 11.3 Outbound connections

Verdict itself opens only these connections outside the run's `OriginSet`:

| Connection | When | Destination | Data sent | Control |
|---|---|---|---|---|
| LLM provider | LLM features enabled | the base URL of the profile selected for each role; local (loopback) by default. A cloud-backed model served through a local Ollama reaches Ollama's cloud service (`https://ollama.com`) through that server | redacted prompts (project summary, source code excerpts, ARIA snapshots and page text, console and server logs); for a cloud provider also its API key, only to that origin | a cloud provider (any non-loopback origin, `https:` only) needs the cloud provider consent for its exact origin (§4.8), checked by the provider gate on every request; a cloud-backed Ollama model also needs the consent for Ollama's cloud origin, and an Ollama model is sent nothing until it is classified (§3.5); "Cloud model" badge while in use |
| Browser download | first run, or after a Playwright upgrade | Playwright's browser CDN | standard download request | shown with progress; can be replaced by a pre-provisioned `PLAYWRIGHT_BROWSERS_PATH` |
| Dependency audit | Standard/Deep mode, **opt-in** per project | the package registry configured for the project | the dependency names and versions from the lockfile (this is what `npm audit` / `pnpm audit` submit) | off by default; consent names the registry origin and payload and is stored for that exact origin; runs as the fixed `CommandPolicy` command `<pm> audit --json` in a trusted workspace |

Without audit consent, dependency audit is skipped and reported as "not run"; it never lowers the score by its absence. The project's own processes are outside this table (§4.8). The desktop shell itself opens no network connections (§4.3). The developer tool `pnpm probe:providers` (§3.5) contacts only the servers named in its environment variables, runs only when started by hand and is not part of the product or CI.

Security probes add no outbound destination: they are restricted to authorised loopback origins already in the run's `OriginSet`.

The audit registry is resolved in order from the environment, project `.npmrc`, user `~/.npmrc` (read-only; only the registry key is read), then the package manager default. Registry values are taken literally; values containing `$`, user information, a query or a fragment, and registry settings in a parent `.npmrc` or global npmrc, make the registry unresolved. Bind addresses are refused. Yarn Classic is supported only with the default Yarn registry; Yarn Berry and bun report `not_run` (`unsupported_package_manager`). Consent is stored under `security.auditConsents`, per canonical project and exact registry destination origin. It must be granted before a run in Dashboard/Settings; the CLI can use `--allow-audit-registry <origin>` for the session plus stored consents, and MCP uses stored consents plus a launch flag. Consent is never taken as a tool argument. Trust and consent are re-checked immediately before spawn. A failed or not-run audit never makes scanning incomplete or lowers the score; advisories become deterministic findings.

---

## 12. Changes from the original brief

The first version of this specification was a single prompt. This table records what was changed while turning it into this document.

| Area | Original | Now | Why |
|---|---|---|---|
| ARIA snapshot | `page.accessibility.snapshot()` | `locator.ariaSnapshot()` for evidence, `@axe-core/playwright` for checks | the old API has been removed from Playwright |
| JSON Schema | `zod-to-json-schema` | `z.toJSONSchema()` (Zod v4) | built in |
| Structured output | the generated schema sent to every server as is | per-vendor wire schemas (OpenAI strict: all properties required, optional ones nullable, forced `null`s filtered before validation; Anthropic: unsupported bounds as hints), no `format` for Ollama cloud-backed models, Zod validation against the original schema (§3.5) | vendors' constrained decoders accept only subsets of JSON Schema; Ollama's cloud service has no structured outputs |
| LLM failure | unspecified | the run continues LLM-free with a redacted reason, unless the front end declines (§3.5) | a missing or unreachable model must not cost the deterministic results |
| DSL example | `StepSchema` used `LocatorSchema` before it was defined | definitions reordered, ARIA role enum | the example would not run (temporal dead zone) |
| URL patterns | "RE2-safe" regex, some fields without length limits | small linear-time pattern grammar (§5.1), bounded pattern and candidate length | Node has no built-in RE2; glob libraries compile to backtracking regular expressions |
| Process spawn | unspecified | package manager resolved outside the workspace, exact `cmd.exe` serialisation for `.cmd` shims, supervised teardown of owned processes, `BROWSER=none` | `.cmd` spawn rules since Node 20.12; shim shadowing; cancel on Windows |
| Trust | the agent installed and started any selected project | workspace trust before install/launch; attach mode for untrusted projects | project code runs with the user's privileges and cannot be sandboxed by Verdict |
| Health score | ambiguous precedence, could show 100 with zero tests | explicit formula, `n/a` rules, re-normalised weights | correctness |
| Models | `qwen2.5-coder:7b` hard-coded | picked from the provider's model list | model names age quickly |
| Scope | Laravel/Rails routes listed, but launch was JS-only | JS/TS managed launch + attach mode for everything else | consistency |
| Structure | single Electron app | `core` / `shared` / `cli` / `desktop` monorepo | CLI and MCP reuse the engine |
| Launch | one process | multi-service launch plan, attach to URL | the Vite + Express fixture needs two processes |
| LLM budget | fixed 25 tests | calibrated by measured tokens/s, streamed generation | a 7B model on CPU cannot emit 25 specs in 60 s |
| Providers | Ollama | Ollama + OpenAI-compatible | LM Studio, llama.cpp, vLLM |
| Cloud models | loopback providers only; a non-loopback URL behind a generic "remote provider" consent | any LLM with an API key: `AnthropicProvider` (native Messages API) and OpenAI-compatible cloud endpoints, built-in profiles, a provider per role, keys in the OS keyring, consent bound to the provider origin, "Cloud model" badge (§3.5, §4.8) | users want Claude, GPT, Gemini and others; local-first stays the default |
| Desktop shell | Electron + `electron-vite`, engine in the main process, `safeStorage` for secrets | Tauri v2 shell, engine as a Node sidecar over NDJSON JSON-RPC, secrets in the OS keyring via `@napi-rs/keyring` ([ADR-0005](adr/0005-tauri-shell-node-sidecar.md)) | smaller footprint and faster start-up, deny-by-default shell, kill-on-close supervision of everything the engine starts; run time is unchanged |
| Flakiness | `flaky` category without a mechanism | one retry in a fresh context | |
| Self-heal | silently rewrote specs | fingerprint-based heal, unique compatible match only, approval required for kept specs | heals can hide regressions or pick the wrong control |
| Failure analysis | LLM only | catalog → stack mapping → LLM → deterministic critic | fewer LLM calls, evidence-backed findings |
| Finding schema | `rootCause` | `observations[]` with evidence IDs + `hypothesis` | separates facts from guesses |
| Privacy | none | redaction at every sink from Phase 1, masked screenshots, loopback provider by default | |
| Extras | — | Web Vitals, OpenAPI smoke, visual regression, eval harness | |
| OpenAPI approval | operations of attached services run unasked | per project and origin approval, bound through `schemaRef`, unanswered means not called, Settings can only revoke, redirects not followed (§9.4, [ADR-0006](adr/0006-openapi-approval-and-origin-binding.md)) | a GET can have side effects, and an `api_get` step has no origin field |
| Spec export | any spec exported | specs with schema-bound `api_get` refused, credentials only under Verdict's variable names (§9.6) | the exported file cannot carry the schema, and a spec must not choose which environment variable is read |
| Phases | MCP in Phase 7, CLI in Phase 4, no CI | CLI in Phase 1, MCP in Phase 4, CI from Phase 0 | |
