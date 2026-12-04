# Verdict — Product and Technical Specification

Status: living document. The phase plan lives in [PHASES.md](PHASES.md), decisions in [adr/](adr/), current progress in [STATUS.md](STATUS.md).

---

## 1. Product

Verdict is a **local-first desktop application** that answers one question within minutes: *"Does my project work, what is broken, why, and how do I fix it?"*

The developer selects a local project folder (or an already running URL) and presses **Run Verdict**. Verdict discovers the project, starts it, explores it in a real browser, generates and runs tests, and delivers a verdict.

Reference category: agentic end-to-end testing services (for example TestSprite), which run in the cloud. Verdict differs in five ways:

- **Fully local.** Source code never leaves the machine by default. The default LLM runs locally (Ollama); any OpenAI-compatible server on a loopback address also works. A non-loopback provider is possible only after an explicit "remote provider" consent that states that redacted source excerpts will leave the machine (§4.8, §11.3).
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
- **Not a sandbox.** Verdict does not contain the user's own application. Managed launch runs the project's scripts and dependencies with the user's privileges, exactly as running them in a terminal would. This is why managed launch requires a trusted workspace (§4.8). `CommandPolicy` and `NetworkPolicy` limit what *Verdict itself* invokes and where *Verdict's* browser and HTTP clients connect; they do not restrict files, credentials or network access of the processes the project starts.

**Host prerequisites.**

- Managed launch: Node.js and the project's package manager (`npm`, `pnpm`, `yarn` or `bun`) installed on the host, outside the project folder (§4.5). Verdict does not bundle a package manager. When none is found, the user is told what is missing and attach mode remains available.
- Browser: the packaged app does not ship a Playwright browser. On first run it downloads the Chromium build that matches its pinned Playwright version into the app data directory, with visible progress and a retry option (§11.3).
- LLM: Ollama or an OpenAI-compatible server for LLM features; without one, Verdict runs LLM-free (Phase 1 behaviour).

---

## 2. Technology stack

| Layer | Choice | Notes |
|---|---|---|
| Workspace | pnpm workspaces monorepo | [ADR-0001](adr/0001-monorepo-core-package.md) |
| Desktop | Electron + `electron-vite` | thin shell over `@verdict/core` |
| Renderer | React 18, TypeScript strict, Tailwind v4, Zustand, TanStack Query over IPC | |
| Core / main | TypeScript strict, `pino` logging | no Electron imports in `packages/core` |
| Browser automation | Playwright programmatic API (not the CLI) | one `Browser`, many `BrowserContext`s |
| Database | SQLite + `drizzle-orm` + drizzle-kit migrations, WAL mode | driver chosen in [ADR-0002](adr/0002-sqlite-driver-abi.md) |
| Validation | Zod v4 for every IPC message, tool I/O and LLM output | JSON Schema via built-in `z.toJSONSchema()` |
| LLM | `AIProvider` interface: `OllamaProvider`, `OpenAICompatibleProvider` | structured output, streaming, abort |
| Static analysis | `@typescript-eslint/typescript-estree` or `ts-morph` for route and form extraction | no semgrep (too heavy) |
| Source maps | `@jridgewell/trace-mapping` | stack trace → `file:line:column`; maps fetched through `SafeHttpClient` |
| Node-side HTTP | in-house `SafeHttpClient` (§4.4) | the only HTTP client in `packages/core`; per-hop origin and address checks, size and time caps |
| Accessibility | `@axe-core/playwright` | deterministic signal |
| Visual diff | `pixelmatch` + `pngjs` | |
| Patch checks | `diff` (`parsePatch`, `applyPatch`) | in-memory only |
| URL patterns | in-house linear-time matcher (§5.1) | small grammar, no regular expressions, no glob library |
| OpenAPI | `@apidevtools/swagger-parser` + `ajv` | GET smoke; external `$ref` resolution disabled (§9.4) |
| Tests | Vitest (unit), Playwright (Verdict's own E2E from Phase 7) | Electron tests under Xvfb on Ubuntu |

Lint rules that are errors: `@typescript-eslint/no-explicit-any`, `import/no-cycle`, `no-restricted-imports` (`electron` inside `packages/core` and `packages/shared`), `no-restricted-globals` (`require`, `process` in the renderer).

---

## 3. Speed budget (non-negotiable)

This is the most important section. Network latency is gone because everything is local, but a local LLM is slower than a cloud one. The architecture has to make up for that.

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
}

const BUDGETS: Record<RunMode, RunBudget> = {
  quick:    { totalMs: 5 * 60_000,  maxTests: 25,  llmCalls: 6,  adaptiveRounds: 0, sast: false, securityProbes: false },
  standard: { totalMs: 15 * 60_000, maxTests: 80,  llmCalls: 20, adaptiveRounds: 2, sast: true,  securityProbes: false },
  deep:     { totalMs: 45 * 60_000, maxTests: 200, llmCalls: 60, adaptiveRounds: 5, sast: true,  securityProbes: true  },
};
```

- `RunOrchestrator` enforces the global deadline. When it expires, a **partial report** is produced from everything gathered so far. "Timed out, no results" never happens.
- Each phase has its own sub-budget. Quick mode: discover 20 s, app start 60 s, plan 45 s, generate 60 s, run 120 s, analyze 45 s. An exhausted phase is shortened, never fatal.
- **First result.** The 30 s first-result target means the first *diagnostic* event (`service_status`, `page_discovered` or a finished smoke test) on a **warm** project: dependencies installed, `ProjectAnalysis` cached and the launch plan persisted. A cold start (install, first discovery) is not bound by it. A diagnostic is not a completed test: "app failed to start: EADDRINUSE" counts. If startup consumes its sub-budget, the run ends with a partial diagnostic report (service status, stderr tails, catalog diagnosis) instead of waiting for the global deadline.
- An `AbortSignal` flows through every LLM stream, Playwright action, child process and DB batch. Cancel stops everything within **2 s**, including every process Verdict started and every descendant it observed (§4.5). Processes Verdict did not start (attached or reused services) are never stopped.

### 3.2 Deterministic first

Everything that can be learned without the LLM is learned without it. LLM calls are counted and logged.

**One call counter.** Each run has a single `LlmCallBudget` initialised from `budget.llmCalls`. It is debited **before** every inference request is sent: calibration, planning, generation, every parse retry, failure analysis and scanner verification (Phase 5). A request that cannot be debited is not sent and the caller takes its deterministic fallback. Model-list and keep-alive requests that produce no completion are not inference requests and are not counted.

LLM calls in Quick mode (at most 6):

1. `calibrate`: only when no cached calibration exists for this model and machine (§3.5); usually 0
2. `plan`: project summary + discovered route/form inventory → test plan (one call, JSON schema)
3. `generate`: plan → `TestSpec[]` (one call, streamed, §3.5)
4. `analyze_failure`: one call per **unique** failure group that the known-failure catalog (§8.2) could not explain, while the counter allows

With a cached calibration and no retries, 4 analysis slots remain. Each calibration or retry removes one analysis slot; analysis never borrows beyond the counter.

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
- The crawler uses the same context pool.
- LLM calls are sequential (one local model at a time), so there are few of them and they are large. Streaming lets the UI show the first token right away.
- Concurrency limits use `p-limit` or a small in-house semaphore.

### 3.4 Cache and incremental work

- `ProjectFingerprint = sha256(package.json files + lockfile + route files + config files)`. If the fingerprint is unchanged, `ProjectAnalysis` is read from the DB and discovery is skipped.
- If `node_modules` exists and the lockfile hash is unchanged, install is skipped.
- If something already listens on a service's expected port, Verdict does not assume it is the project's dev server. It is reused only if Verdict can identify it (the PID owning the port is a process Verdict started earlier for this project and recorded, or its command line runs inside the project folder; this identifies the process, not the app it serves, and is a heuristic the UI labels as such) **or** the user confirms "reuse the app on :3000" for this run. An unidentified listener is never sent credentials or probes without that confirmation. The UI then says "reusing running app on :3000". A reused service is treated like an attached one: it is never stopped by Verdict (§4.5).
- Specs that passed are stored with lifecycle `test_specs.status = 'kept'` (§6). A new run executes them first (regression), then the new ones. The generator receives the slugs and titles of existing specs with the instruction not to duplicate them.
- Playwright browsers are downloaded once; `PLAYWRIGHT_BROWSERS_PATH` points into the app data directory.

### 3.5 LLM optimisation

- **Model routing.** `planner` and `generator` use a small, fast coder model; `analyzer` may use a larger one. Settings has two separate model pickers filled from the provider's model list (`/api/tags` for Ollama, `/v1/models` for OpenAI-compatible servers). No model name is hard-coded; the docs list a recommended class (7–8B instruct coder model, 4-bit quantised).
- **Provider endpoint.** The provider base URL must be a loopback address by default (`localhost`, `127.0.0.1`, `[::1]`), checked on the resolved address. Provider requests go through `SafeHttpClient` (§4.4) with redirects to other origins refused. They do not use its default 10 s total timeout: the total timeout is the smaller of the remaining phase sub-budget and the remaining run deadline, plus a separate idle timeout (default 30 s without a received byte, which also covers model loading). A non-loopback base URL requires the "remote provider" consent (§4.8).
- **Structured output.** The JSON Schema comes from `z.toJSONSchema()` applied to the LLM-facing schema. Complete request payloads:
  - Ollama `POST /api/chat`: `{ model, messages, stream, format: <schema>, options: { temperature: 0 }, keep_alive }`.
  - OpenAI-compatible `POST /v1/chat/completions`: `{ model, messages, stream, temperature: 0, response_format: { type: 'json_schema', json_schema: { name: 'verdict_<purpose>', strict: true, schema: <schema> } }, stream_options: { include_usage: true } }`.
  Servers differ in which schema keywords they honour, so the parsed output is always validated with Zod; constrained decoding is an optimisation, not the validation step. If a server rejects `json_schema` or `stream_options`, the adapter retries once without the rejected field (falling back to `response_format: { type: 'json_object' }` plus the schema in the system prompt); this retry is debited (§3.2) and the capability is cached per server and model. A parse failure gets **one** retry, then a deterministic fallback (for example, continue with smoke specs only if planning fails).
- **Hardware calibration.** During warm-up (below), if no fresh calibration is cached, the provider generates a fixed short completion; this request is debited from the call counter (§3.2). Throughput comes from the provider's own counters where available:
  - Ollama: `tokensPerSec = eval_count * 1e9 / eval_duration` (`eval_duration` is in nanoseconds); a missing or zero `eval_duration` falls back to wall time.
  - OpenAI-compatible: `usage.completion_tokens / (wall time from first to last streamed token)`. If the server reports no `usage`, completion tokens are estimated with `estimateTokens()` on the received text and the calibration is marked `estimated`.
  The result is cached per provider, model and machine and refreshed every 7 days or on `[Recalibrate]`.
  `calibratedMaxTests = clamp(floor(generateBudgetSec * tokensPerSec / AVG_SPEC_TOKENS), 1, budget.maxTests)` with `AVG_SPEC_TOKENS ≈ 250`. Estimates below 5 are allowed and shown as such. The mode picker shows the resulting estimate ("~18 tests on this machine"). The estimate predicts *generated* specs; *accepted* (passed validation) and *executed* specs are counted separately in `run_metrics`.
- **Streaming spec generation.** The generator streams `{ "specs": [ ... ] }`. An incremental JSON parser emits each array element as soon as it closes; the element is validated (`TestSpecSchema` + `SpecValidator`) and pushed onto the runner queue right away. Test execution overlaps with generation instead of waiting for the full answer. If the stream fails midway for a recoverable reason (disconnect, server error, the generate phase's own sub-budget), specs that were already validated are kept and keep running; the incomplete tail is discarded. If the abort comes from the global deadline or from cancel, queued and active specs are cancelled as well; accepted specs are still persisted as records (`skipped`) and listed in the partial report. If a retry is debited, the generator receives the slugs of the specs already accepted, and duplicates (same slug, or same normalised step list) are dropped before queueing.
- **Context budget.** Every payload is measured with `estimateTokens()`. When it exceeds `maxInputTokens` (default 6k), it is truncated: DOM → ARIA snapshot, console → last 20 lines, network → only 4xx/5xx.
- **Warm-up.** When a run starts, a `keep_alive` request is sent in parallel with discovery so the model is in memory by the time it is needed. When calibration is due, the calibration completion rides on the same request and is debited as one call.
- **Redaction.** Every payload passes through the redactor (§11.1) before it leaves the process, and streamed model output passes through it before it is emitted as `llm_token` events.
- **Accounting.** Every call is written to `ai_runs`: purpose, model, prompt hash, input/output tokens, latency, parse success.

### 3.6 Progressive results

The UI never sits on a "please wait" screen. Events flow over a typed `RunEvent` bus:

```ts
type RunEvent =
  | { type: 'phase'; phase: RunPhase; status: 'started' | 'done' | 'skipped'; elapsedMs: number }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'service_status'; service: string; status: 'starting' | 'up' | 'reused' | 'failed'; url?: string }
  | { type: 'page_discovered'; url: string; status: number; errors: number }
  | { type: 'test_started'; testId: string; title: string }
  | { type: 'test_finished'; testId: string; result: TestResultSummary }
  | { type: 'finding'; finding: Finding }
  | { type: 'score_updated'; score: HealthScore }
  | { type: 'llm_token'; callId: string; token: string }
  | { type: 'run_finished'; summary: RunSummary; partial: boolean };
```

In the desktop app, events go main → preload → renderer over `run:event`. The CLI prints them as NDJSON with `--json`. The health score is recomputed after every finished test.

Every event is redacted (§11.1) before it is written to `run_events` or fanned out to any subscriber. `llm_token` events are not forwarded token by token: the stream is buffered and flushed through the redactor at line boundaries (or every 256 characters). A hold-back buffer keeps any tail that could still be the start of a pattern match until no pattern can match it any more; a PEM `-----BEGIN … PRIVATE KEY-----` opening is held until its `END` marker or a 16 KB cap, and the held block is then masked as a whole. The same rule applies to service stdout/stderr before lines enter the ring buffer (§4.5).

### 3.7 Speed metrics

At the end of each run, `run_metrics` stores: total duration, per-phase durations, total LLM latency, LLM call count (by purpose), measured tokens/s, calibrated estimate, generated / accepted / executed spec counts, worker count, cache hits and misses. The dashboard shows a line such as "Run took 3m 42s · 6 LLM calls · 23 tests · 4 workers".

---

## 4. Architecture

### 4.1 Repository layout

```
apps/desktop/          Electron app (electron-vite): main, preload, renderer
packages/shared/       Zod schemas and types: IPC contract, TestSpec, Finding, RunEvent, settings
packages/core/         Engine: orchestrator, services, policies, db, ai, analysis (no Electron)
packages/cli/          `verdict` CLI: `run` (Phase 1), `mcp` (Phase 4)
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

The desktop main process, the CLI and the MCP server are adapters over this engine.

### 4.2 Process diagram (desktop)

```
┌─────────────────────────────────────────────────────────────┐
│ Renderer (React)                                            │
│   pages/ Dashboard · RunView · TestDetail · History · Settings│
│   stores/ runStore (events → state) · settingsStore          │
│   window.verdict.* (typed, contextBridge)                    │
└───────────────┬─────────────────────────────────────────────┘
                │ IPC (Zod-validated, typed channels)
┌───────────────▼─────────────────────────────────────────────┐
│ Preload — contextBridge.exposeInMainWorld('verdict', api)    │
└───────────────┬─────────────────────────────────────────────┘
┌───────────────▼─────────────────────────────────────────────┐
│ Main — ipc/ handlers → @verdict/core engine                  │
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
│                   OpenAICompatibleProvider, PromptRegistry,  │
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
│   security/       Redactor                                    │
└─────────────────────────────────────────────────────────────┘
```

### 4.3 Electron security

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`.
- The renderer has **no** access to the filesystem, shell, child processes, network or DB. Everything goes through IPC.
- Every IPC channel is a `{ request: ZodSchema, response: ZodSchema }` pair in `packages/shared/src/ipc-contract.ts`. Main, preload and renderer all derive their types from this contract, and main validates every request at runtime.
- **Sender validation.** Payload validation says nothing about who sent it. Every handler is registered through one wrapper that, before parsing the payload, checks that `event.sender` is the app's own `webContents`, that `event.senderFrame` is its main frame (`senderFrame === sender.mainFrame`), and that the frame URL has the app's trusted origin (the `electron-vite` dev server origin in development, `app://verdict` in production). The packaged renderer is served from the custom scheme `app://verdict`, registered with `protocol.registerSchemesAsPrivileged` as standard and secure, whose handler serves only files from the app bundle; `file://` is never used, so the origin check identifies the app's own documents exactly. Anything else is rejected and logged.
- **Navigation and windows.** `will-navigate` and `will-redirect` are cancelled unless the target is the app's own entry. `setWindowOpenHandler` returns `{ action: 'deny' }`; external links are opened with `shell.openExternal` only for `https:` URLs after a confirmation. `<webview>` is disabled (`will-attach-webview` prevented). Permission requests (`setPermissionRequestHandler`) are denied.
- **CSP.** Production: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`, set by response header (with a matching `<meta>` fallback). `connect-src 'self'` keeps the renderer off the network; all data, including screenshots, arrives over IPC. Development relaxes only `script-src`/`connect-src` to the `electron-vite` dev server origin for hot reload.
- `dangerouslySetInnerHTML` is forbidden; ARIA/DOM snapshots are shown in `<pre>` with escaping.

### 4.4 Policy layer (the agent's own safety)

These policies govern what **Verdict itself** reads, spawns and connects to. They are not a sandbox for the project's own processes (§1.1, §4.8).

- **`PathPolicy`** is the only way `packages/core` reads project files. The workspace root is canonicalised once with `fs.realpath.native` when the workspace is trusted or attached.
  - `PathPolicy.open(input)`: resolve the candidate against the root, canonicalise it with `fs.realpath.native` (which also yields the on-disk case, so no blanket case folding is applied), and reject it unless the canonical path equals the root or starts with `root + sep`. Then **open** the file (`O_RDONLY`, plus `O_NOFOLLOW` on Linux), `fstat` the opened handle and compare `dev` + `ino` with a `stat` of the canonical path. On mismatch (the path was swapped for a link between check and open) the handle is closed and the read is refused. All reads use the verified handle, never the pathname again. Node has no `openat`-style API, so a parent-directory swap timed between these calls is mitigated, not eliminated; Verdict only reads, never writes, through this path.
  - Comparison of canonical paths is exact (ordinal). Because both sides come from `realpath`, this is correct for case-insensitive volumes and for Windows directories with per-directory case sensitivity enabled.
  - Writes into the workspace do not exist in Verdict; patches are only applied in memory (§8.5).
- **`CommandPolicy`** only spawns allowlisted commands, and only for a trusted workspace (§4.8):
  - Verbs: `npm | pnpm | yarn | bun` × `install | run <script> | start | dev`. Phase 5 adds one fixed, opt-in command: `<pm> audit --json` (§11.3).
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
  - `context.route('**/*')` aborts any request whose resolved origin is not in `OriginSet` or the user's network allowlist, and logs it as `blocked_requests`. Blocked CDN or font requests do not fail a test; blocked `document`, `xhr` and `fetch` requests become warnings. Playwright calls a route handler only for the first URL of a redirect chain, so the handler forwards allowed requests with `route.fetch({ maxRedirects: 0 })`: a 3xx response is passed to the browser only if its resolved `Location` origin is allowed, and the browser's request for the next hop goes through the route again.
  - Test contexts are created with `serviceWorkers: 'block'`, because `context.route()` does not see requests made by service workers.
  - WebSockets are governed with `context.routeWebSocket('**/*', …)`: connections to an origin in `OriginSet` (with `ws`/`wss` mapped to `http`/`https`) are passed through with `connectToServer()`, all others are closed.
  - Credentials (`storageState`, filled passwords) are used only on origins in `OriginSet`. Cookies are not port-scoped, so in a context loaded with `storageState` an allowlisted origin outside `OriginSet` is never contacted by the browser: the route handler fetches it through a separate credential-free request context and fulfils the request with that response.
- **`SafeHttpClient`** is the only HTTP client in `packages/core` (source maps §8.3, OpenAPI §9.4, health checks §4.5, LLM provider §3.5). For every hop, including each redirect (redirects are followed manually, at most 3):
  - the URL's origin must be in the caller's allowed set (`OriginSet`, or the provider endpoint);
  - the host is resolved once and the **connected** address is checked (loopback-only callers refuse a non-loopback address, which also defeats DNS rebinding of `*.localhost`-style names);
  - response size (default 10 MB; source maps 20 MB), total time (default 10 s; provider calls use the deadline-derived timeouts in §3.5) and decompressed size are capped; bodies are streamed and aborted at the cap.
  An ESLint rule forbids `fetch`, `http.request`, `https.request` and `undici` imports elsewhere in `packages/core`.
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
- **Process supervision** ([ADR-0004](adr/0004-process-supervision.md)). The guarantee is scoped to processes Verdict started and the descendants it observed; Node has no built-in Windows Job Object or cgroup API, and Verdict does not promise more than it can check.
  - Ownership starts at creation: every spawned PID is recorded with its start time. While the run is active, a `ProcessTracker` samples the descendant tree every 500 ms (Windows: `Win32_Process` parent links via a single long-lived PowerShell/CIM query; Linux: `/proc/<pid>/stat` parent and process group) and adds every new descendant with its start time to the owned set. A descendant stays owned after its parent exits. Ports that owned PIDs listen on are recorded as owned ports.
  - Cancel and teardown: Windows `taskkill /pid <pid> /T /F` for each owned root, then `taskkill /F` for every still-alive owned PID (re-parented descendants are not reached by `/T`). Linux: children start with `detached: true` in their own process group; cancel sends `SIGTERM` to every owned process group, then `SIGKILL` to the groups and to every remaining owned PID after 1.5 s. PID reuse: direct children are signalled through their `ChildProcess` handle; any other PID or process group is signalled only if its start time (for a group, the leader's) is re-read immediately before signalling and matches the recorded one. A PID whose identity cannot be established is never signalled and is reported as a possible survivor.
  - Verification: after teardown, each owned PID is checked independently (alive **and** same start time, so a reused PID is not mistaken for a survivor) and each owned port must be free. Survivors are reported as a `warn` event with PID and command line, never silently ignored.
  - Attached services and reused listeners (§3.4) are never owned and never killed.
  - Limits: a descendant that starts and detaches between two samples can be missed. If such leaks are observed, Job Objects (Windows) and an owned cgroup (Linux) are the follow-up (ADR-0004).
- Port detection: stdout regex (`localhost:\d+`, `Local:`, `listening on`), then confirmation that an **owned** PID listens on that port. Health check through `SafeHttpClient`: GET on the service's `healthUrl` (default `/`) returns any status below 500 within the timeout. A listener that is not owned goes through the reuse rules in §3.4.
- Each service has an stdout/stderr ring buffer of the last 200 lines; lines are redacted (§11.1) before they enter the buffer.

### 4.6 Launch modes

```ts
type RunTarget =
  | { kind: 'managed'; projectPath: string }
  | { kind: 'attach'; url: string; projectPath?: string };
```

**Managed (multi-service).** `WorkspaceDetector` reads `pnpm-workspace.yaml`, `package.json#workspaces` and `turbo.json`, and looks for root scripts that use `concurrently`, `npm-run-all` or `turbo`.

- If the root `dev` script already starts everything, that single command is the launch plan.
- Otherwise each workspace package with a `dev` or `start` script and a web or server framework dependency becomes a service. Each service records `{ name, cwd, command, expectedPort?, healthUrl }`.
- The service that serves HTML is the crawl entry point.

The resulting `LaunchPlan` (including the resolved package manager path, §4.4) is shown to the user, can be edited, and is persisted per project. Managed launch requires a trusted workspace (§4.8). All services start in parallel; each reports `service_status`. A failed backend does not block the frontend crawl, and its stderr tail becomes evidence. The origins of the started services form the run's `OriginSet` (§4.4).

**Attach.** The user supplies a URL of an app that is already running. Attach mode runs nothing from the project and works for untrusted folders. Discovery of a project folder is optional: with a folder, route extraction, OpenAPI lookup and source-map resolution still work (read-only, through `PathPolicy`); without one, Verdict tests the URL only. The attach URL's origin, confirmed by the user, is the run's `OriginSet`. By default the URL must be loopback. A non-loopback URL requires an explicit setting plus confirmation for each run. Active requests beyond browsing need separate authorisation for an attached service: OpenAPI calls need an approved operation set (§9.4), and security probes (Phase 6) need a per-run probe authorisation and never run against non-loopback targets.

### 4.7 RunOrchestrator state machine

```
IDLE → DISCOVERING → STARTING_APP → CRAWLING → PLANNING → GENERATING
     → RUNNING → ANALYZING → [ADAPTING → RUNNING]* → SCANNING → REPORTING → DONE
     (any state) → CANCELLED | FAILED
```

- `STARTING_APP` is `skipped` in attach mode.
- `CRAWLING` and `PLANNING` overlap: the plan call is sent once the crawler has finished its first 5 pages **or** the crawl has completed, whichever comes first, and crawling continues.
- `GENERATING` and `RUNNING` overlap through streaming generation (§3.5).
- Smoke specs do not wait for `RUNNING`; they execute as pages are discovered. Together with `service_status` events this is how first diagnostic results appear within 30 s on a warm project (§3.1).
- Every transition is written to `runs.phase` and `run_events`, so after a crash it is visible where the run was.

### 4.8 Trust model

**Workspace trust.** Installing dependencies runs their lifecycle scripts (`preinstall`, `postinstall`, …), and starting the app runs arbitrary project code. Neither can be made safe by inspecting script names or bodies. Before Verdict installs or launches anything from a folder, the folder must be **trusted**, like an editor's trusted-folder prompt:

- The prompt names the canonical folder path, states that "install and launch run this project's code with your privileges; Verdict does not sandbox it", and shows the launch plan with resolved commands.
- Trust is stored per canonical path in `workspace_trust` (§6) and can be revoked in Settings. A trusted folder whose `package.json` scripts or lockfile hash changed since trust was granted shows the changed scripts again before the next install or launch.
- An untrusted folder can only be used in attach mode and for read-only analysis (route extraction, OpenAPI lookup, source maps).
- CLI: `verdict run <path>` refuses managed launch for an untrusted folder unless `--trust-workspace` is given; in a TTY it asks. `--yes` does not imply trust.

**What Verdict contains, and what it does not.** `CommandPolicy` limits what Verdict spawns, `PathPolicy` what Verdict reads, `NetworkPolicy` and `SafeHttpClient` where Verdict's browser and HTTP clients connect. The user's app and its dependencies run unrestricted, as they would in a terminal. Verdict makes no claim about their filesystem, credential or network access.

**Grants for non-interactive front ends (MCP).** The MCP server (`verdict mcp`, Phase 4) is driven by a client that may itself be steered by untrusted content, so authority never comes from tool arguments:

- Authorised workspace roots and attachable origins come only from the server's launch configuration (`verdict mcp --root <dir> … --origin <url> …`) or the MCP client's configured roots, intersected with Verdict's own trust store. A path or URL argument outside the grants is refused.
- `get_findings`, `get_failure_bundle` and run listings are scoped by root **and** origin: a managed run is visible only if its project is inside a granted root; an attach run only if its attach origins are granted, and its source evidence (source excerpts, mapped file locations, patches) only if its project folder is also inside a granted root. An attach run without such a folder exposes browser-side evidence only. An unknown or foreign run ID returns "not found", the same answer as for a missing run.
- Managed launch, dependency install and active probes require host-mediated approval through the MCP elicitation mechanism (the user confirms in the client). If the client offers no approval channel, these operations are refused (fail closed); attach-mode runs against granted origins remain possible.

**Remote provider consent.** A non-loopback LLM base URL is accepted only after the user enables "remote provider" in Settings (or passes `--allow-remote-provider` to the CLI) and acknowledges: "Prompts, including redacted source excerpts, page text and logs, will be sent to <host>." The consent is stored with the exact origin; changing the URL asks again. The provider status in the UI shows "remote" in a warning colour.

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
- **Listeners first.** When a test's context is created, and before its first `goto`, the runner installs `page.on('pageerror')`, `page.on('console')`, `page.on('response')` and `page.on('requestfailed')`. It records the main-document response of every navigation (`goto` returns it; client-side navigations without a document request keep the last one). `expect_response` and the `expect_no_*` assertions evaluate these records, so a response that arrived before the assertion step is not missed. A non-zero `windowMs` waits that long after the assertion starts (or after `load`, whichever is later) and evaluates again.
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
                score_json, metrics_json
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
                rule_id?, target?                                        (required for scanner and probe findings)
ai_runs         id, run_id, purpose, model, prompt_hash, input_tokens, output_tokens, usage_reported, latency_ms,
                tokens_per_sec, parse_ok, retry_of?
calibration     id, provider, model, machine_id, tokens_per_sec, estimated, measured_at
settings        key, value_json
```

- **Shared enums.** Every enum column (spec origin, spec status, result status, evidence kind, finding source, severity, category, patch status) is defined once as a Zod enum in `packages/shared` and used by both the drizzle schema and the API schemas. Each persisted domain type has an explicit row mapper (`toRow` / `fromRow`) in `db/mappers/`, and a round-trip test per type (domain → row → domain is identity).
- **Provenance vs. lifecycle.** `origin` records who produced a spec and never changes; `status` records whether it is kept for regression. Keeping an `llm` spec sets `status = 'kept'` and leaves `origin = 'llm'`.
- **Finding sources.** `runner` is used for findings the runner produces itself (a flaky result, §9.1); `visual` findings are owned by a page (`page_id`) and have no `result_id`. A finding has at least one of `result_id`, `page_id`, or neither for run-level scanner findings. Scanner and probe findings persist their `rule_id` and a canonical `target` (workspace-relative path with `/` separators, or URL reduced to origin + pathname), which are the deduplication keys of the security score (§7).
- **Spec identity and revisions.** A spec's identity is its DB `id`; `slug` is a readable name unique within a project, so two projects can both have `login-works`. Every change to a spec's steps (an approved heal, a manual edit) creates a new immutable `spec_revisions` row and moves `current_revision_id`. `test_results` reference the revision that was executed, so history shows what a past run really ran, even after later heals.
- **Evidence ownership.** Evidence belongs to a result, a page or a finding (`owner_kind` + `owner_id`), and always to a run. A page-level visual diff is owned by the page; observations of an LLM finding cite evidence of its result.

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

security   = 1 − min(1, 0.4 × critical + 0.2 × high + 0.05 × medium + 0.01 × low)     (from Phase 5)
             counts are unique (findings.rule_id, findings.target) scanner and probe findings that survived verification
             (deterministic, or LLM-verified with confidence ≥ 0.8); it is a penalty sum with no denominator,
             because a project has no meaningful "number of possible vulnerabilities"
             n/a if the scanner did not run or did not complete (Quick mode, timeout, error)

overall    = weighted mean of the available sub-scores with re-normalised weights
             base weights: functional 0.5, stability 0.3, a11y 0.2
             with security (Phase 5): functional 0.4, stability 0.25, a11y 0.15, security 0.2
             re-normalisation: weights of n/a sub-scores are dropped and the rest divided by their sum
             n/a if functional is n/a
```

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
- **Server.** An HTTP 500 is a completed response; by itself it carries no server stack. A server location is only available when the service logs the exception to stderr. Services start with `--enable-source-maps`, which makes Node translate such logged stacks to source positions **if** source maps exist (TypeScript or bundled servers) — it cannot create a location for code that logs nothing. `StackMapper` correlates a 5xx response with stderr stack traces logged by the owning service within ±2 s of the response and parses their frames from the ring buffer. This time-window correlation is heuristic: the observation records whether the stack was the only one in the window or one of several, and the finding's confidence is lowered in the second case.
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
3. **Patch.** The diff is parsed with `diff.parsePatch` into per-file patches. For every file patch, both header paths (`---` and `+++`, with `a/`/`b/` prefixes stripped) must resolve through `PathPolicy` to the **same** verified file from step 1; creations, deletions, renames and `/dev/null` headers are rejected. Then each file patch is applied **in memory** with `diff.applyPatch` to that file's verified contents (strict context, no fuzz), and `critic_json` records per file whether all hunks matched. The overall result is stored as `patch_status: 'applies' | 'does_not_apply' | 'rejected' | 'none'`: `applies` only if every file patch applied, `rejected` if any header path failed verification. "Applies" means the hunks match the current files, not that the fix is correct, and the UI says so.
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

### 9.2 Self-heal with approval

Healing needs something that survived the change. A renamed button cannot be found again by its old name, and a broad text match can pick a different control and report a false pass. Healing therefore works from the most recent passing fingerprint for the executed revision and step (`locator_fingerprints`, §5.2, §6), or, for a revision that has not passed yet, the most recent one of its predecessor for an unchanged step; never from the failing locator alone.

If a locator matches nothing, the runner builds candidates from the fingerprint's **independent** identifiers, in this order: `data-testid`, associated label, `input` `name`, placeholder, and the old accessible name. A candidate is accepted only if all of the following hold:

- it resolves to **exactly one** element on the page;
- that element is semantically compatible: same ARIA role as the fingerprint (and same input `type` for inputs);
- it agrees with the fingerprint on at least one identifier other than the one that changed (for example the same test id, or the same label and nearby heading).

If no candidate qualifies, or two candidates resolve to different elements, nothing is healed: the step fails as usual and the result carries a "locator update needed" note with the fingerprint and the ARIA snapshot.

If a candidate qualifies:

- The result is marked `healed: true` with `heal_json` (old locator, new locator, matched identifiers) and the test continues.
- For `llm` or `adaptive` specs created in the same run, the healed locator becomes a new spec revision directly.
- For **kept** specs, the change is stored in `pending_heal_json` and shown to the user. On approval it becomes a new immutable revision (§6). Until then, every run reports "passed with heal", because a changed button label can itself be the regression.

### 9.3 Web Vitals

`VitalsCollector` injects a `PerformanceObserver` with `addInitScript` and collects LCP and CLS, plus TTFB from navigation timing, for each crawled page. After `load` it waits 1 s for things to settle. Values are stored in `pages` and shown as indicative only ("dev server").

### 9.4 OpenAPI smoke

`OpenApiLocator` looks for `openapi.{json,yaml,yml}` or `swagger.{json,yaml}` in the workspace (through `PathPolicy`). On the running app it probes `/openapi.json`, `/swagger.json`, `/api-docs` and `/v3/api-docs` through `SafeHttpClient`, on origins in the run's `OriginSet` only. Fetching the document from these fixed paths is allowed for attached services too; it is what builds the approval checklist below. Only the operations need approval.

**Parsing limits.** A document from the running app or the workspace is untrusted input:

- External `$ref` resolution is **off**: `swagger-parser` is configured with `resolve: { external: false }`, so neither files nor URLs are fetched. A workspace document that uses relative file references can be enabled per project; each referenced file must then pass `PathPolicy`, and URL references stay disabled.
- Limits: document ≤ 5 MB, ≤ 2 000 operations, `$ref` depth ≤ 32, ≤ 200 `api_get` specs per run, and schema compilation plus validation with `ajv` (`allErrors: false`) bounded to 2 s per response; a response body is read up to 1 MB.
- Server URLs from the document's `servers` field are ignored. Every request goes to the service origin the document came from (or, for a workspace document, the API service origin of the launch plan), and only if that origin is in `OriginSet`.

**Operations.** For every **GET** operation whose required parameters can be filled from `example` or `default` values, `OpenApiSpecFactory` emits an `api_get` spec. The spec expects a documented 2xx status and validates the body against the response schema with `ajv`. Non-GET methods are never called. GET can still have side effects in a poorly designed API, so:

- managed launch of a trusted workspace: all eligible GET operations run;
- attached or reused services: the user first approves the operation set (a checklist of method + path, all unchecked by default except paths without parameters); only approved operations run, and the approval is stored per project and origin.
- Each `api_get` spec is bound to the service origin it was generated for. Before every execution, including retries and regression runs of kept specs (§3.4), the runner checks that this origin is in the current run's `OriginSet` and, for an attached or reused service, that the operation is still in the current approval; otherwise the spec is `skipped` with the reason.

### 9.5 Visual regression

For kept pages, a PNG screenshot is taken at a fixed viewport with `animations: 'disabled'` and `caret: 'hide'`, and compared with `pixelmatch` (threshold 0.1) against the approved baseline in `visual_baselines`.

- More than 1 % changed pixels gives a `visual` finding (low); more than 10 % gives medium. The finding is owned by the page (`page_id`), and the diff image is evidence of kind `visual_diff` owned by the same page (§6).
- Baselines are created on the first run of a page and replaced only after user approval. An approved image is copied to `<dataDir>/baselines/<projectId>/`, outside the run folder, so it survives deletion of the run that produced it.
- Evidence screenshots stay JPEG; baselines are PNG because lossy compression breaks pixel diffs.

---

## 10. UI

Simple, dark theme by default, one accent colour. Pages:

- **Dashboard:**
  - project picker (last 5 projects) or "Attach to URL"
  - workspace trust prompt the first time a folder is used for managed launch (§4.8)
  - mode picker (Quick / Standard / Deep) with calibrated time and test estimates
  - `[Run Verdict]`
  - provider status (green or red dot + model name)
- **RunView:**
  - phase progress bar with elapsed time and budget on top
  - service status chips
  - live log (`RunEvent` stream) on the left, live test table in the middle
  - health score ring and finding counters on the right
  - Cancel button
- **TestDetail:** failure bundle (§8.6). Passed tests show the step timeline and duration. Pending heals and visual baseline changes are approved here.
- **History:** run list; select two runs to see a diff (new failures / fixed / still failing / newly flaky).
- **Settings:**
  - provider (Ollama / OpenAI-compatible), base URL (loopback by default; "remote provider" consent for anything else, §4.8), planner model, analyzer model, `[Test connection]`, `[Recalibrate]`
  - worker count, network allowlist
  - test credentials (email/password, encrypted with Electron `safeStorage`). If `safeStorage` is unavailable, or on Linux `safeStorage.getSelectedStorageBackend()` returns `basic_text` (no keyring), credentials are kept in memory for the session only and the UI says so; they are never written to disk
  - trusted workspaces (list, revoke) and dependency audit opt-in (§11.3)
  - launch plan editor for the current project

A Quick run must be possible without touching any setting.

---

## 11. Security and privacy

### 11.1 Redaction

`security/Redactor` exists from Phase 1. It is applied at the point where data is **produced**, before persistence and before event fan-out, because an export filter cannot remove a secret that is already on disk or already streamed. Sinks:

- every LLM payload, and streamed model output before it becomes `llm_token` events (§3.6)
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

These values are masked literally. Redaction runs before truncation, so partial secrets are never left behind. Unit tests cover each pattern, the dynamic set, each sink above, a secret split across two stream chunks, and a multiline PEM key streamed in small chunks.

Redaction is defence in depth, not a guarantee. The README says so.

**Credential storage.** Test credentials are stored with Electron `safeStorage` only when a protected backend is available. On Linux with the `basic_text` backend, or when encryption is unavailable, they are session-only (§10). The CLI never stores credentials; it reads them from environment variables for the current run.

### 11.2 Invariants (enforced by tests)

- Nothing produced by the LLM is `eval`ed, spawned or used as a filesystem path or navigation target without passing a policy.
- The renderer has no `require`, `process` or `fs` access, and every IPC handler rejects senders other than the app's main frame (§4.3).
- `packages/core` does not import `electron`, and uses no HTTP client other than `SafeHttpClient`.
- Nothing is installed or launched from an untrusted workspace (§4.8).
- No request from Verdict's browser or HTTP clients reaches a destination not permitted for that caller: `OriginSet` and the allowlist for the browser and app-facing HTTP, the provider endpoint for LLM calls, and the destinations in §11.3 for the browser download and the consented audit.
- No unredacted seeded secret appears in `run_events`, evidence files, NDJSON output or provider requests.
- Security probes (Phase 6) refuse non-loopback targets and targets without probe authorisation.

### 11.3 Outbound connections

Verdict itself opens only these connections outside the run's `OriginSet`:

| Connection | When | Destination | Data sent | Control |
|---|---|---|---|---|
| LLM provider | LLM features enabled | configured base URL, loopback by default | redacted prompts (project summary, page text, logs, source excerpts) | non-loopback needs "remote provider" consent (§4.8) |
| Browser download | first run, or after a Playwright upgrade | Playwright's browser CDN | standard download request | shown with progress; can be replaced by a pre-provisioned `PLAYWRIGHT_BROWSERS_PATH` |
| Dependency audit | Standard/Deep mode, **opt-in** per project | the package registry configured for the project | the dependency names and versions from the lockfile (this is what `npm audit` / `pnpm audit` submit) | off by default; the consent dialog names the registry origin and the payload, and the consent is stored with that exact origin, resolved from the project's configuration before each audit and asked again if it changed; runs as the fixed `CommandPolicy` command `<pm> audit --json` in a trusted workspace |

Without audit consent, dependency audit is skipped and reported as "not run"; it never lowers the score by its absence. The project's own processes are outside this table (§4.8).

---

## 12. Changes from the original brief

The first version of this specification was a single prompt. This table records what was changed while turning it into this document.

| Area | Original | Now | Why |
|---|---|---|---|
| ARIA snapshot | `page.accessibility.snapshot()` | `locator.ariaSnapshot()` for evidence, `@axe-core/playwright` for checks | the old API has been removed from Playwright |
| JSON Schema | `zod-to-json-schema` | `z.toJSONSchema()` (Zod v4) | built in |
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
| Flakiness | `flaky` category without a mechanism | one retry in a fresh context | |
| Self-heal | silently rewrote specs | fingerprint-based heal, unique compatible match only, approval required for kept specs | heals can hide regressions or pick the wrong control |
| Failure analysis | LLM only | catalog → stack mapping → LLM → deterministic critic | fewer LLM calls, evidence-backed findings |
| Finding schema | `rootCause` | `observations[]` with evidence IDs + `hypothesis` | separates facts from guesses |
| Privacy | none | redaction at every sink from Phase 1, masked screenshots, loopback provider by default | |
| Extras | — | Web Vitals, OpenAPI smoke, visual regression, eval harness | |
| Phases | MCP in Phase 7, CLI in Phase 4, no CI | CLI in Phase 1, MCP in Phase 4, CI from Phase 0 | |
