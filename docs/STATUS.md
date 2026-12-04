# Verdict Status

## Current phase

Phase 2 — not started.

## Open pull request

none.

## Last CI result

green on Windows and Ubuntu (Phase 1).

## Next step

Phase 2 (local and cloud LLM providers, hardware calibration, planning, streamed spec generation).

## Phase log

| Phase | Status | PR | Notes |
|---|---|---|---|
| 0 | done | #3 and #4 | workspace, engine contract, database, secret store, CLI engine, Tauri shell with supervised sidecar, hidden-window E2E |
| 1 | done | #5 | discovery, multi-service launch, attach mode, trust, policies, crawler, smoke runner, redaction, scorer, `verdict run`, desktop dashboard/run view/history, evaluation harness v0 (9/9 seeded defects, 0 false positives) |
| 2 | planned | — | — |
| 3 | planned | — | — |
| 4 | planned | — | — |
| 5 | planned | — | — |
| 6 | planned | — | — |
| 7 | planned | — | — |

## Known follow-ups

- The shell forwards raw sidecar stderr to its own console without redaction; only the published tail is redacted.
- One Windows database test timed out once in CI under load; keep the migration retry budget below the test timeout.
