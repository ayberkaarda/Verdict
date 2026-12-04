# ADR-0001: Monorepo with an Electron-free core package

- Status: Accepted
- Date: 2026-12-04

## Context

Verdict has three front ends over the same engine: the desktop app, a CLI for CI pipelines (`verdict run --json`), and an MCP server for coding assistants (`verdict mcp`). If the engine lives inside the Electron main process, the CLI and MCP server would either have to ship Electron or force a large extraction refactor later.

The engine (orchestrator, discovery, launcher, browser automation, analysis, database) does not need anything from Electron. The desktop-specific parts are windows, IPC, `safeStorage` and native dialogs.

A headless engine is also easier to test: CI can drive full runs through the CLI without a display.

## Decision

Use a pnpm workspace with four packages:

| Package | Responsibility | May depend on |
|---|---|---|
| `packages/shared` | Zod schemas and types: IPC contract, `TestSpec`, `Finding`, `RunEvent`, settings | `zod` only |
| `packages/core` | The engine, exposed as `createVerdictEngine()` returning an `AsyncIterable<RunEvent>` per run | `shared`, Node and libraries; **never** `electron` |
| `packages/cli` | `verdict run`, later `verdict mcp` | `core`, `shared` |
| `apps/desktop` | Electron main/preload/renderer; adapts IPC to the engine | `core`, `shared` |

Platform capabilities that differ between hosts (secret storage, confirmation prompts, data directory) are injected into the engine as small interfaces. Examples: `SecretStore` (which reports whether it persists secrets or keeps them for the session only), `ConfirmationPort` (dialog in the desktop app, `--yes`/TTY prompt in the CLI, host-mediated elicitation in the MCP server; it fails closed when the host offers no approval channel) and `dataDir`. Workspace trust and grants (SPEC §4.8) are engine state; only the way the user is asked differs per front end.

Lint rules enforce the boundaries: `no-restricted-imports` blocks `electron` in `core` and `shared`, and `import/no-cycle` prevents cycles.

## Consequences

- The CLI is available from Phase 1 and doubles as the integration test harness. The MCP server (Phase 4) is a thin adapter.
- The engine API must be designed for streaming and cancellation from the start (`AbortSignal`, async iterables), which the speed budget requires anyway.
- Native dependencies used by `core` must load in both plain Node and Electron. This drives [ADR-0002](0002-sqlite-driver-abi.md).
- There is slightly more setup in Phase 0 (workspace config, per-package `tsconfig`, project references).
