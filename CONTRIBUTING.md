# Contributing

Verdict is a personal portfolio project and is not open for outside contributions at the moment. Issues and suggestions are welcome. The rest of this document describes how changes are made in this repository.

Keep changes focused and describe the current repository behavior accurately. Section references in code comments and documents (for example "SPEC §4.3") point to [docs/SPEC.md](docs/SPEC.md); the scope and acceptance criteria of each phase are in [docs/PHASES.md](docs/PHASES.md), and architectural decisions are recorded in [docs/adr/](docs/adr/).

## Branches and commits

Use one branch per change: `feat/phase-N-<topic>` for phase work, `fix/...` or `docs/...` otherwise. Keep commits small and focused, with plain, imperative messages, for example `Add engine contract, JSON-RPC framing and method dispatch`.

Work outside the current phase is not done in advance. An implementation that deliberately differs from the specification updates `docs/SPEC.md` in the same change; an architectural decision gets an ADR.

## Before opening a pull request

Run the repository gates from the root:

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

They cover both languages: `pnpm lint` also runs `cargo fmt --check` and `cargo clippy -D warnings`, `pnpm test` runs `cargo test --workspace` after Vitest, and `pnpm build` ends with `cargo build --workspace`. `pnpm format` applies Prettier and rustfmt.

Every pull request runs CI on Windows and Ubuntu, and is merged only when CI is green on both.

## Generated files

The Rust shell forwards only the engine methods in `apps/desktop/src-tauri/generated/engine-methods.json`. This list is generated from the engine contract in `packages/shared` and is never edited by hand. After adding or changing a method, regenerate it and commit the result with the change:

```sh
pnpm gen
```

`pnpm lint` runs `pnpm gen:check`, so a stale list fails locally and in CI.

## Conventions

- Every engine method is declared with `defineMethod` in `packages/shared`, with Zod schemas for params and result and an explicit exposure (`renderer`, `internal` or `shell-local`). Only `renderer` and `shell-local` methods reach the allowlist.
- `packages/core` and `packages/shared` never import `@tauri-apps/*`; the renderer never imports `@verdict/core`, Node built-ins, `require` or `process`. ESLint enforces these boundaries and forbids cycles and `any`.
- Policies, parsers, the scorer and the critic get tests that fail when the logic is reverted.
- Tests that open a window keep it hidden (Xvfb on Linux, a hidden window on Windows); never rely on a visible window.
