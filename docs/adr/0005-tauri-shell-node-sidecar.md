# ADR-0005: Tauri v2 shell with a Node engine sidecar

- Status: Accepted
- Date: 2026-12-04

## Context

The first plan used Electron for the desktop app: the engine (`@verdict/core`) would run inside the Electron main process, a preload script would bridge IPC, and Electron's `safeStorage` would protect stored secrets. Three things made us revisit that before any shell code existed:

- **Footprint.** An Electron app ships its own Chromium and Node, about 100 MB installed, with matching memory use and start-up time. Verdict already downloads a Playwright Chromium for testing (SPEC §1.1), so a second, bundled Chromium only for the UI is pure overhead.
- **Shell attack surface.** In Electron, the security of the app depends on getting many settings right (`contextIsolation`, `sandbox`, sender-frame checks, a privileged custom scheme, navigation and permission handlers). Each one is a place to get it wrong. Tauri's model is deny-by-default: the webview has no Node at all, and it can only call what a capability grants.
- **Supervision.** [ADR-0004](0004-process-supervision.md) left an open limit: Node has no API for a Windows Job Object or a Linux cgroup, so a descendant that detaches between two samples can survive a crash of the app. A native shell can close most of that gap for free.

Run time is not a reason. A Verdict run is dominated by LLM inference, the Playwright browser and the user's own dev server; the shell does not change any of them. The gains are footprint, start-up, memory and the shell's attack surface.

A full rewrite of the engine in Rust was considered and rejected. The engine depends on Playwright's programmatic API: its locator engine (role, label and text locators with auto-waiting), `locator.ariaSnapshot()`, `context.route()`/`routeWebSocket()` and `@axe-core/playwright`. None of these exists for Rust in comparable quality; rebuilding them over raw CDP would be a large, risky project with no user-visible benefit. The CLI and the MCP server (ADR-0001) also need the engine in Node.

## Decision

The desktop app is a **Tauri v2** application. The engine keeps running in Node, as a **sidecar** process of the shell.

### Processes

```
Renderer (React, Vite; system webview: WebView2 on Windows, WebKitGTK 4.1 on Linux)
   │  invoke('engine_call', { method, params })      listen('engine://event')
   ▼
Rust shell (Tauri v2): capability + origin check, method allowlist, size cap, JSON-RPC envelope, supervisor
   │  NDJSON JSON-RPC 2.0 over stdin/stdout
   ▼
Sidecar: <bundled-node> <cli-entry> engine --stdio → @verdict/core
```

- The sidecar is the **same CLI entry point and the same core** that `verdict run` and `verdict mcp` use (`packages/cli`), started with its `engine --stdio` command on the bundled Node (see Packaging). There is no desktop-only engine code path.
- **Protocol.** One JSON-RPC 2.0 message per line (NDJSON) on the sidecar's stdin and stdout. Requests and responses carry an `id`; run events are notifications (`run.event`). The sidecar's stdout is reserved for the protocol: logging goes to stderr and the log file, and `console.log` is redirected to stderr at sidecar start-up so a stray write cannot corrupt the stream. End of stdin means "shut down": the sidecar cancels active runs, tears down owned processes (SPEC §4.5) and exits.

### The renderer's only door

- The renderer can call exactly **one** Tauri command, `engine_call(method, params)`, and listen to engine events (`engine://event`, `engine://status`). It has no `shell`, `fs`, `http` or `process` plugin, no asset protocol and no `withGlobalTauri`.
- `engine_call` is registered through the app manifest, so it needs an explicit permission. The only capability file grants `allow-engine-call`, `core:event:allow-listen` and `core:event:allow-unlisten`, to the `main` window, for the app's own origin only (no `remote` entry). `core:default` is not granted.
- Inside the command, the shell checks that the calling webview is the `main` window and that its current URL has the app's own origin (the Vite dev server origin in development); anything else is rejected and logged.
- **Method allowlist.** The shell is a thin proxy: it checks that `method` is in an allowlist and that the request is within the size cap. The allowlist is **generated at build time** from the engine contract in `packages/shared` (the same `defineMethod` table the engine registers its handlers from) into a JSON file that `build.rs` embeds; CI fails if the generated file is out of date. Each contract entry records its exposure: `renderer`, `internal` (engine-only, such as `engine.shutdown` and health checks) or `shell-local`. Exposure is opt-in, so only `renderer` and `shell-local` methods enter the allowlist; a test adds an `internal` method and checks that the allowlist is unchanged.
- **Envelope and correlation.** The invoke carries only `{ method, params }`, so Rust builds the JSON-RPC 2.0 request, allocates its `id` per sidecar instance and maps each reply back to its pending invoke. A frame that cannot be correlated (unparseable, unknown `id`, or an oversized line whose `id` is lost), and the exit of the sidecar, reject every outstanding call of that instance.
- **Shell-local methods.** A few methods in the same allowlist are handled by the shell itself and never reach the sidecar: `shell.pickFolder` (the native folder picker of the dialog plugin, Rust side) and `shell.openExternal` (opener plugin, Rust side; `https:` only, after a confirmation). The renderer never gets the dialog or opener plugin itself. Their params bypass the engine's Zod validation, so Rust validates them (serde with unknown fields denied, plus explicit checks) before a plugin is invoked.
- **Size cap.** A renderer request over 1 MiB is rejected before it is forwarded to the sidecar (Tauri has already received the invoke body, so the cap protects the engine, not the shell's own memory). The shell reads sidecar output with a bounded line reader that stops buffering at 8 MiB; an oversized line is discarded and logged, and because its `id` cannot be trusted, all outstanding calls of that instance fail. Evidence images are returned one per call.
- **Validation stays at the core boundary.** For engine methods the shell checks only that the method is allowed and the size fits. Params and results are validated with Zod in the engine (SPEC §4.3), exactly as for the CLI and MCP front ends. Duplicating the engine schemas in Rust would create a second source of truth that drifts; only the few shell-local params are validated in Rust.

### Supervision

The shell starts, watches and stops the sidecar.

- **Start-up and restart.** The sidecar is started at app launch. If it exits unexpectedly, any active run is marked failed (the run row already records its last phase, SPEC §4.7), the renderer receives `engine://status`, and the shell restarts it with back-off; after 3 crashes within 60 s it stops and shows the error with the sidecar's stderr tail.
- **Shutdown.** On app close the shell sends `engine.shutdown`, waits up to 5 s for teardown, then kills what remains as below.
- **Windows.** Each sidecar instance runs in its own Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and without `JOB_OBJECT_LIMIT_BREAKAWAY_OK`. Kill-on-close fires when the *last* handle to the job closes, so the job is unnamed, its handle is non-inheritable and only the shell holds it, and the sidecar is created with an explicit handle-inheritance list (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`) that contains only its stdio pipe ends. The sidecar is created suspended (`CREATE_SUSPENDED`), assigned to the job, then resumed, so no descendant can be created outside the job; if assignment fails, the suspended process is terminated and never resumed. Every descendant (package manager, dev servers, bundler workers, Playwright's Chromium) inherits the job. When the shell exits, crashes or is killed, the OS closes the job handle and terminates every process in it. When the sidecar crashes, the shell terminates its job before starting the next instance, so a crashed engine's services cannot outlive it.
- **Linux.** The sidecar is started in its own process group with `prctl(PR_SET_PDEATHSIG, SIGKILL)`, set in the child before `exec`. `PR_SET_PDEATHSIG` fires when the parent *thread* exits, so the sidecar is spawned from a supervisor thread that lives as long as the app. The shell records its PID before spawning, and the child exits if `getppid()` no longer matches it after `prctl` (the shell died before the signal was armed). When the sidecar exits, or shutdown times out, the shell observes the exit without reaping (`waitid` with `WNOWAIT`), kills the sidecar's process group and then reaps, so the group ID cannot have been reused. The shell is **not** a child subreaper: a subreaper adopts orphans from its whole process tree, and parentage alone cannot tell a crashed engine's workers from webview helpers or applications opened through `shell.openExternal`. Killing only the sidecar's own group never touches unrelated processes; a test asserts that an unrelated child of the shell survives an engine restart.

### Packaging

- The official Node binary for the target platform, at the pinned version, is staged with Tauri's target-triple suffix (for example `node-x86_64-pc-windows-msvc.exe`) and bundled as an `externalBin`. The CLI entry point (`packages/cli`, bundled with core) and its production `node_modules` (including the native addons `better-sqlite3` and `@napi-rs/keyring`, installed for that same Node version) are bundled as resources.
- The supervisor launches `<bundled-node> <absolute-cli-entry> engine --stdio` with piped stdio, resolving both paths from the app's install and resource directories. A packaged app never relies on a `verdict` shim on the host.
- The installers come from the Tauri bundler: NSIS on Windows, AppImage on Linux (Phase 7).
- The bundled Node runs only the engine. Managed launch of the user's project still uses the host's Node and package manager (SPEC §1.1, §4.5); attach mode works without them.

### Testing the desktop app

- **Windows:** the E2E build starts WebView2 with `--remote-debugging-port` (through `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`), and the tests attach with Playwright's `chromium.connectOverCDP`. Release builds pass no debugging flag and remove that variable from their environment before the webview is created. WebView2 also reads additional arguments from administrator-set registry policy; that is a machine-administrator boundary the app does not control, and the Phase 7 release check documents it.
- **Linux:** `tauri-driver` (WebDriver, backed by `WebKitWebDriver`) under Xvfb.
- The scenarios are written once against a small page-driver interface with these two back ends.
- Windows are created hidden in tests; no visible window is needed in CI.

## Consequences

- **Smaller and faster to start.** The installed shell is a few MB plus the bundled Node, instead of a full Chromium. The engine's own performance is unchanged.
- **Smaller attack surface.** No Node in the renderer, one command, one window, capability-scoped events, no remote origins. The shell's security section (SPEC §4.3) is a short list of configuration checks, each covered by a test.
- **Kill-on-close.** On Windows, the Job Object closes ADR-0004's open limit for the desktop app: nothing Verdict's engine started survives the app. On Linux the guarantee is narrower: a crashed or stopped sidecar's process group is killed, but project services that the engine runs in their own process groups are stopped only by the engine's own teardown, so they can survive a sidecar crash. If the shell exits without cleanup (`SIGKILL`, crash), `PR_SET_PDEATHSIG` stops the sidecar alone and any descendant can survive. A delegated per-instance cgroup remains the follow-up there. CLI and MCP runs keep the observed-descendant guarantee of ADR-0004.
- **Two webviews to support.** The renderer runs on WebView2 (Chromium) on Windows and WebKitGTK on Linux. CSS and JavaScript features must work on both; differences (fonts, form controls, some newer CSS features) are caught by the Linux E2E suite. The minimum Linux target is a distribution that ships WebKitGTK 4.1 (for example Ubuntu 22.04).
- **Rust in the toolchain.** CI installs the stable Rust toolchain and, on Ubuntu, the WebKitGTK 4.1 development packages, and runs `cargo clippy -- -D warnings` and `cargo test` next to the pnpm gates. Rust code is kept deliberately small: proxy, allowlist, envelope and correlation, size cap, shell-local param checks, supervisor.
- **Two processes.** Engine calls cross one extra hop (renderer → Rust → sidecar). The added latency is well under a millisecond per message and irrelevant next to LLM and browser work.
- **One native runtime for the database.** The database is opened only from Node (sidecar, CLI, MCP), never from the shell, which removes the dual-runtime ABI problem of [ADR-0002](0002-sqlite-driver-abi.md).
- **Secret storage moves into core.** The shell has no secret API; `SecretStore` is implemented in core with the OS keyring, shared with the CLI ([ADR-0001](0001-monorepo-core-package.md)).
