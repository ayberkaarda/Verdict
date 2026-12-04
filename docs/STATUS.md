# Verdict Status

## Current phase

Phase 3 — done (failure analysis and regression memory).

## Open pull request

#7 (Phase 3).

## Last CI result

green on Windows and Ubuntu (Phase 2).

## Next step

Phase 4 (Standard mode, export, OpenAPI, visual regression, MCP).

## Phase log

| Phase | Status | PR | Notes |
|---|---|---|---|
| 0 | done | #3 and #4 | workspace, engine contract, database, secret store, CLI engine, Tauri shell with supervised sidecar, hidden-window E2E |
| 1 | done | #5 | discovery, multi-service launch, attach mode, trust, policies, crawler, smoke runner, redaction, scorer, `verdict run`, desktop dashboard/run view/history, evaluation harness v0 (9/9 seeded defects, 0 false positives) |
| 2 | done | #6 | Ollama, OpenAI-compatible and Anthropic providers, profiles, origin-bound keys, cloud consent, call budget, calibration, streamed planning and generation, full DSL runner, AuthBootstrap, Settings providers UI, LLM fallback; real-model measurements pending a reference machine with a local model |
| 3 | done | #7 | failure grouping per server endpoint, known-failure catalog, browser and server stack mapping (response-time correlation, declared and undeclared proxies), LLM analyzer with evidence-cited findings, deterministic critic with patch verification, test detail bundle UI, kept/retired spec lifecycle with immutable revisions and fingerprints, kept specs first and in the generator prompt, History diff, flaky retry that keeps an interrupted first failure, digest-matched self-heal with approval, eval harness v1 |
| 4 | planned | — | — |
| 5 | planned | — | — |
| 6 | planned | — | — |
| 7 | planned | — | — |

## Known follow-ups

- Phase 2 real-model acceptance (Quick run under 5 min with a pinned local model, calibration accuracy over 5 runs, `pnpm probe:providers` against LM Studio, llama.cpp and vLLM) has not been measured: no local model server was available. All provider behaviour is covered by recorded-mock contract tests.
- Phase 3 LLM analysis quality (the analyzer's findings, critic outcomes and patch `applies` rate) is covered only by recorded-mock tests: the `llm-detection` eval scenario was skipped because no model provider was available. Every LLM-free scenario (`catalog-econnrefused`, `server-location`, `history-diff`, `flaky`, `heal-a`, `heal-b`) passes.
- A result whose retry the run interrupted is stored as attempt 1's failure, but `retryInterrupted` is not persisted or shown: the test detail view cannot tell it apart from a plain failure.

- The shell forwards raw sidecar stderr to its own console without redaction; only the published tail is redacted.
- One Windows database test timed out once in CI under load; keep the migration retry budget below the test timeout.
