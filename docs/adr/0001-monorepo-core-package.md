# ADR-0001: Monorepo with a shell-independent core package

- Status: Accepted (amended 2026-12-04 for [ADR-0005](0005-tauri-shell-node-sidecar.md))
- Date: 2026-12-04

## Context

Verdict has three front ends over the same engine: the desktop app, a CLI for CI pipelines (`verdict run --json`), and an MCP server for coding assistants (`verdict mcp`). If the engine lived inside the desktop shell, the CLI and MCP server would either have to ship the shell's runtime or force a large extraction refactor later.

The engine (orchestrator, discovery, launcher, browser automation, analysis, database, secret storage) does not need anything from the desktop shell. The desktop-specific parts are the window, the renderer, the engine proxy, sidecar supervision and native dialogs ([ADR-0005](0005-tauri-shell-node-sidecar.md)).

A headless engine is also easier to test: CI can drive full runs through the CLI without a display.

## Decision

Use a pnpm workspace with four packages:

| Package | Responsibility | May depend on |
|---|---|---|
| `packages/shared` | Zod schemas and types: engine JSON-RPC contract, `TestSpec`, `Finding`, `RunEvent`, settings | `zod` only |
| `packages/core` | The engine, exposed as `createVerdictEngine()` returning an `AsyncIterable<RunEvent>` per run | `shared`, Node and libraries; **never** `@tauri-apps/*` or UI code |
| `packages/cli` | `verdict run`, `verdict engine --stdio` (the desktop sidecar), later `verdict mcp` | `core`, `shared` |
| `apps/desktop` | Tauri v2 app: `src/` (React renderer, built with Vite) and `src-tauri/` (Rust shell: engine proxy, sidecar supervisor, native dialogs) | renderer: `shared` (types only) and `@tauri-apps/api`; never `core` |

The desktop app does not link the engine. It starts the CLI's `engine --stdio` command on a bundled Node as a sidecar and talks to it over NDJSON JSON-RPC ([ADR-0005](0005-tauri-shell-node-sidecar.md)), so all three front ends run the same CLI binary and the same core.

Platform capabilities that differ between hosts (confirmation prompts, data directory) are injected into the engine as small interfaces. Examples: `ConfirmationPort` (dialog in the desktop app, `--yes`/TTY prompt in the CLI, host-mediated elicitation in the MCP server; it fails closed when the host offers no approval channel) and `dataDir`. Workspace trust and grants (SPEC §4.8) are engine state; only the way the user is asked differs per front end.

**Secret storage** lives in core and is shared by every front end. `SecretStore` is implemented with `@napi-rs/keyring` (a Node-API addon over the OS keyring: Windows Credential Manager, the Secret Service on Linux). It reports whether it persists secrets or keeps them for the session only. On Linux it selects the Secret Service backend explicitly, because the addon could otherwise fall back to kernel keyutils silently, and a successful write would not reveal which backend is active; without a running Secret Service it uses Verdict's own in-memory, session-only store and says so. This is tested on Linux with the Secret Service absent and keyutils available. Secrets are never written to disk in any other form. The CLI reads the same keyring entries the desktop app writes.

Lint rules enforce the boundaries: `no-restricted-imports` blocks `@tauri-apps/*` in `core` and `shared`, and blocks `core` and Node built-ins in the renderer; `import/no-cycle` prevents cycles.

## Consequences

- The CLI is available from Phase 1 and doubles as the integration test harness. The MCP server (Phase 4) is a thin adapter.
- The engine API must be designed for streaming and cancellation from the start (`AbortSignal`, async iterables), which the speed budget requires anyway.
- Native dependencies used by `core` (the SQLite driver, the keyring addon) load only in Node: the host Node for the CLI and MCP server, and the bundled Node for the desktop sidecar. The bundled Node is pinned to the same major version as CI, so one set of prebuilt binaries serves both ([ADR-0002](0002-sqlite-driver-abi.md)).
- There is slightly more setup in Phase 0 (workspace config, per-package `tsconfig`, project references).
