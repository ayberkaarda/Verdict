# Verdict Status

## Current phase

Phase 3 — not started.

## Open pull request

none.

## Last CI result

green on Windows and Ubuntu (Phase 2).

## Next step

Phase 3 (known-failure catalog, source-map stack mapping, LLM failure analysis, deterministic critic, regression memory, flaky retry, approved self-heal).

## Phase log

| Phase | Status | PR | Notes |
|---|---|---|---|
| 0 | done | #3 and #4 | workspace, engine contract, database, secret store, CLI engine, Tauri shell with supervised sidecar, hidden-window E2E |
| 1 | done | #5 | discovery, multi-service launch, attach mode, trust, policies, crawler, smoke runner, redaction, scorer, `verdict run`, desktop dashboard/run view/history, evaluation harness v0 (9/9 seeded defects, 0 false positives) |
| 2 | done | #6 | Ollama, OpenAI-compatible and Anthropic providers, profiles, origin-bound keys, cloud consent, call budget, calibration, streamed planning and generation, full DSL runner, AuthBootstrap, Settings providers UI, LLM fallback; real-model measurements pending a reference machine with a local model |
| 3 | planned | — | — |
| 4 | planned | — | — |
| 5 | planned | — | — |
| 6 | planned | — | — |
| 7 | planned | — | — |

## Known follow-ups

- Phase 2 real-model acceptance (Quick run under 5 min with a pinned local model, calibration accuracy over 5 runs, `pnpm probe:providers` against LM Studio, llama.cpp and vLLM) has not been measured: no local model server was available. All provider behaviour is covered by recorded-mock contract tests.
- Passed specs are not yet replayed first in later runs (regression memory is Phase 3).

- The shell forwards raw sidecar stderr to its own console without redaction; only the published tail is redacted.
- One Windows database test timed out once in CI under load; keep the migration retry budget below the test timeout.
