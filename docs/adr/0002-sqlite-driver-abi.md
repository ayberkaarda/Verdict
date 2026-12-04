# ADR-0002: SQLite driver

- Status: Accepted (pending Phase 0 CI verification)
- Date: 2026-12-04

## Context

`packages/core` owns the database ([ADR-0001](0001-monorepo-core-package.md)). The first version of this ADR had to find a driver that loads in two runtimes at once: the desktop shell's embedded JavaScript runtime and plain Node. A native addon built for one runtime's ABI does not load in the other, and a pnpm workspace has one installed copy per version, so a rebuild for one side broke the other on the same checkout.

[ADR-0005](0005-tauri-shell-node-sidecar.md) removes that problem. The desktop shell is Rust and never opens the database; the engine runs in Node everywhere:

- the desktop sidecar (`verdict engine --stdio`, on the bundled Node)
- the CLI and the MCP server (on the host Node)
- CI (on the pinned Node LTS line)

The bundled Node is pinned to the same major version as CI, so one installed set of prebuilt binaries serves all of them.

Requirements:

1. One `pnpm install` gives a working desktop sidecar **and** a working CLI on Windows and Linux.
2. drizzle-orm support, with drizzle-kit migrations.
3. WAL mode and foreign keys.
4. Acceptable write throughput for event logging (thousands of `run_events` rows per run, batched).
5. Packaged as a resource of the Tauri bundle without a rebuild step: the production `node_modules` are installed for the bundled Node version.

## Decision

Use **`better-sqlite3`** with **`drizzle-orm/better-sqlite3`** and drizzle-kit migrations.

- It is the most mature drizzle driver, synchronous (no promise overhead per statement in batched inserts) and ships prebuilt binaries for current Node versions on Windows and Linux.
- Its ABI is specific to the Node major version. That is acceptable now that only Node loads it: CI, development and the bundled sidecar Node share one pinned major version, and packaging installs the production dependencies for exactly that version.
- Repositories in `packages/core/src/db` keep an async interface regardless of the driver, so a later switch touches only the connection module.

**Phase 0 verification.** The status becomes "Accepted" without qualification when Phase 0 CI shows, on Windows and Ubuntu:

- a clean `pnpm install` loads `better-sqlite3` in the CLI and in the sidecar (both started from the build output, the sidecar with the Node version that will be bundled);
- the drizzle-kit migration runs, WAL mode and foreign keys are on;
- 10 000 batched `run_events` inserts in WAL mode complete, plus a paginated read; the times are recorded here.

The pinned versions (Node, `better-sqlite3`, `drizzle-orm`, `drizzle-kit`) are recorded here at the same time. If the verification fails, this ADR returns to "Proposed" and the alternatives below are measured.

## Alternatives (not chosen)

- **libSQL** (`libsql` Node-API binding, used through `@libsql/client` with a local `file:` URL by `drizzle-orm/libsql`). Node-API is ABI-stable, which was its main advantage when two runtimes had to load the driver. With a single runtime that advantage no longer applies, and it adds an async client layer and a second SQLite implementation to track. It remains the first alternative if `better-sqlite3` prebuilds become a problem.
- **`node:sqlite`.** No native build at all. It is a release candidate only on recent Node lines, and drizzle's `node:sqlite` driver exists only on its 1.0 release-candidate line, not on the stable line at the time of writing. Worth revisiting once both are stable on the pinned Node LTS.

## Consequences

- Upgrading the pinned Node major version (CI and bundled sidecar together) or the driver re-runs the load, migration and throughput checks in CI.
- The CLI on a user's machine runs on the host Node; `better-sqlite3` prebuilds for that version are fetched at install time like for any Node package.
