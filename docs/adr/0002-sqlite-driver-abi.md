# ADR-0002: SQLite driver usable from both Electron and Node

- Status: Proposed (to be decided by the Phase 0 spike)
- Date: 2026-12-04

## Context

`packages/core` owns the database ([ADR-0001](0001-monorepo-core-package.md)) and runs in two runtimes:

- the Electron main process (desktop app)
- plain Node (CLI, MCP server, CI)

The original plan named `better-sqlite3`. It is a native addon compiled against a specific runtime ABI. A build for Electron does not load in Node, and the other way round. In a pnpm workspace there is one installed copy per version, so rebuilding it for Electron (for example with `@electron/rebuild`) breaks the CLI on the same checkout, and the reverse.

Requirements:

1. One `pnpm install` gives a working desktop app **and** a working CLI on Windows and Linux.
2. drizzle-orm support, with drizzle-kit migrations.
3. WAL mode and foreign keys.
4. Acceptable write throughput for event logging (thousands of `run_events` rows per run, batched).
5. Packaged with `electron-builder` without special steps beyond the usual native-module handling.

## Options

**A. `better-sqlite3` + run the CLI through Electron (`ELECTRON_RUN_AS_NODE=1`).**
Keeps the synchronous API and the most mature drizzle driver (`drizzle-orm/better-sqlite3`). The dev workflow needs a rebuild step for Electron. This option **changes requirement 1 and the runtime list above**: the CLI, the MCP server and CI no longer run on plain Node but on the Electron binary (about 100 MB) in Node mode. If chosen, the ADR must record that requirement change explicitly, and the CLI package must depend on `electron`.

**B. libSQL through drizzle's libSQL driver.**
Two packages are involved and must not be confused:

- `libsql` (libsql-js) is the native binding: a Node-API addon (built with napi-rs, prebuilt per platform) with a synchronous, `better-sqlite3`-style API. Node-API is ABI-stable, so the same binary loads in Node and in Electron without a rebuild.
- `@libsql/client` is an asynchronous client. For `file:` URLs it uses the `libsql` binding underneath; for remote URLs it speaks HTTP/WebSocket to a libSQL server.

`drizzle-orm/libsql` is built on `@libsql/client`, so Verdict would use the async client with a local `file:` URL and never a remote URL. libSQL reads and writes ordinary SQLite files and supports WAL. The engine is async anyway.

**C. `node:sqlite` (alone, or behind an adapter with `better-sqlite3` in Electron).**
`node:sqlite` needs no native build. It was experimental in Node 22 and is a release candidate in recent Node lines (25.7 and later). Whether it is usable inside Electron depends on the Node version embedded in the pinned Electron release, and on whether that build exposes the module without a flag. Drizzle documents a `node:sqlite` driver on its 1.0 release-candidate line, not on the stable line at the time of writing. If both pinned runtimes expose a usable `node:sqlite`, one driver suffices; otherwise this becomes two drivers behind one repository interface, which doubles the test surface.

## Decision criteria for the spike

The spike pins exact versions before measuring, and records them here: Node (the CI LTS line), Electron (and the Node version it embeds), `drizzle-orm`, `drizzle-kit`, and the driver packages (`libsql`, `@libsql/client`, `better-sqlite3`). It implements the `run_events` insert and query path with each candidate that remains viable, using the exact client drizzle would use (for B: `@libsql/client` with a `file:` URL), and measures:

- Installs and loads from one `pnpm install` in Node and in Electron, on Windows and Ubuntu CI
- For C: `node:sqlite` availability and behaviour in **both** pinned runtimes (Node and Electron's embedded Node), before any two-driver design is considered
- drizzle-kit migration run in both runtimes
- 10 000 batched `run_events` inserts in WAL mode (time) and a paginated read
- Packaged app size delta and `electron-builder` configuration needed (for B: unpacking the platform-specific `libsql` binary from the asar archive)

Preferred outcome: **Option B**, if it meets every requirement, because it removes the ABI problem instead of working around it. Option C with a single driver is the second choice if `node:sqlite` works in both pinned runtimes with a stable drizzle driver. Option A is the fallback, together with the recorded change to the plain-Node CLI requirement.

## Consequences

- Repositories in `packages/core/src/db` are written against drizzle and an async interface regardless of the driver, so the decision only touches the connection module.
- This ADR is updated to "Accepted" with the pinned versions and the measured numbers before Phase 0 is merged.
- Upgrading Electron (and with it the embedded Node) or the driver re-runs the load and migration checks in CI.
