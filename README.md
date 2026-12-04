Türkçe: [README.tr.md](README.tr.md)

# Verdict

**Verdict checks whether your local project works, finds what is broken, and explains why.**

## Design preview
> Design mockups of the planned interface. They will be replaced by real screenshots once the app ships.

![Run view: live log, tests and health score](docs/images/design/02-run-view.png)

| Dashboard<br><img src="docs/images/design/01-dashboard.png" alt="Dashboard" width="100%"> | Failure bundle<br><img src="docs/images/design/03-test-detail.png" alt="Failure bundle" width="100%"> |
| --- | --- |
| History<br><img src="docs/images/design/04-history.png" alt="History" width="100%"> | Providers<br><img src="docs/images/design/05-settings-providers.png" alt="Providers" width="100%"> |
| Workspace trust<br><img src="docs/images/design/06-workspace-trust.png" alt="Workspace trust" width="100%"> | Cloud consent<br><img src="docs/images/design/07-cloud-consent.png" alt="Cloud consent" width="100%"> |

## Why

- **Local-first:** source code stays on your machine by default with a local model; cloud models (Anthropic, OpenAI, Google Gemini, Groq, OpenRouter, any OpenAI-compatible endpoint) can be used with your own API key after explicit consent.
- **Fast:** Quick mode is designed to deliver a first verdict within five minutes.
- **Specs, not code:** a model writes constrained `TestSpec` documents; a deterministic runner executes them.
- **Regression memory:** previously passing specs run first, making yesterday's working flows easy to recheck.
- **Failure bundles:** each failure brings together the failing steps, screenshot, accessibility, console and network evidence, an evidence-backed hypothesis, and a mechanically checked suggested patch.

## How it works

```text
discover → launch/attach → crawl + smoke → plan → streamed generation → run
  → known-failure catalog → stack mapping → LLM analysis → deterministic critic → report
```

## Key principles

- **Deterministic first:** gather what can be learned without a model before making model calls.
- **Policy layer:** validate model output and route filesystem, navigation and patch actions through explicit policies.
- **Local only:** project source and run data stay on the machine; the default provider is local.
- **Redaction is defence in depth:** secrets are masked across model payloads, evidence and exports, but redaction is not a guarantee.
- **Explicit trust:** Verdict installs or launches a project only after the folder is marked trusted; untrusted projects can still be tested in attach mode. Verdict does not sandbox your own app.

## Tech stack

| Area | Technology |
|---|---|
| Workspace | pnpm workspaces monorepo |
| Desktop | Tauri v2 (Rust) shell, React, TypeScript; Node engine as a sidecar |
| Core | TypeScript, Playwright |
| Database | SQLite, Drizzle ORM |
| Validation | Zod |
| Model providers | Ollama, LM Studio and other OpenAI-compatible servers (local); Anthropic, OpenAI, Gemini, Groq, OpenRouter (cloud, opt-in) |
| Tests | Vitest; Playwright for Verdict end-to-end tests in Phase 7 |

## Repository layout

| Path | Purpose |
|---|---|
| `apps/desktop` | Tauri desktop application (React renderer + Rust shell) |
| `packages/core` | Test orchestration and analysis engine |
| `packages/shared` | Shared types and contracts |
| `packages/cli` | Command-line interface |
| `fixtures` | Example projects for development and evaluation |
| `eval` | Evaluation harness and measurements |
| `docs` | Specification, phase plan, decisions and status |

## Roadmap

| Phase | Scope |
|---|---|
| 0 | Monorepo skeleton, typed IPC contract, database, strict lint, tests, CI (Windows + Ubuntu) |
| 1 | Workspace trust, discovery, multi-service launch and attach mode, crawler, Web Vitals, smoke tests, redaction, CLI, evaluation harness v0 |
| 2 | Local and cloud LLM providers, hardware calibration, planning, streamed spec generation |
| 3 | Known-failure catalog, source-map stack mapping, LLM failure analysis, deterministic critic, regression memory, flaky retry, approved self-heal |
| 4 | Adaptive testing, spec export, OpenAPI smoke, visual regression, MCP server |
| 5 | Static security scanner |
| 6 | Active security probes (localhost only) |
| 7 | Verdict's own end-to-end tests, Windows and Linux installers (Tauri bundler), demo |

**Status:** Pre-alpha: specification complete, Phase 0 not started.

## Demo and evaluation

The demo recording and measured detection rate and run time will be published once Phases 1 and 3 land.

## Documentation

- [Specification](docs/SPEC.md)
- [Phase plan](docs/PHASES.md)
- [Architecture decisions](docs/adr/)
- [Current status](docs/STATUS.md)
