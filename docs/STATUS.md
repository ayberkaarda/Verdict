# Verdict Status

## Current phase

Phase 7 — done (Verdict's own end-to-end tests, packaging, first-run provisioning, trust and consent history, report sharing); the manual clean-VM acceptance run is pending.

## Open pull request

None.

## Last CI result

green on Windows and Ubuntu: CI, E2E and bundles with the packaged smoke and the release-build debug-port check (Phase 7, PR #11).

## Next step

Manual clean-VM acceptance run with `docs/release/vm-checklist.md` against the published v0.1.0 release bundles.

## Phase log

| Phase | Status | PR | Notes |
|---|---|---|---|
| 0 | done | #3 and #4 | workspace, engine contract, database, secret store, CLI engine, Tauri shell with supervised sidecar, hidden-window E2E |
| 1 | done | #5 | discovery, multi-service launch, attach mode, trust, policies, crawler, smoke runner, redaction, scorer, `verdict run`, desktop dashboard/run view/history, evaluation harness v0 (9/9 seeded defects, 0 false positives) |
| 2 | done | #6 | Ollama, OpenAI-compatible and Anthropic providers, profiles, origin-bound keys, cloud consent, call budget, calibration, streamed planning and generation, full DSL runner, AuthBootstrap, Settings providers UI, LLM fallback; real-model measurements pending a reference machine with a local model |
| 3 | done | #7 | failure grouping per server endpoint, known-failure catalog, browser and server stack mapping (response-time correlation, declared and undeclared proxies), LLM analyzer with evidence-cited findings, deterministic critic with patch verification, test detail bundle UI, kept/retired spec lifecycle with immutable revisions and fingerprints, kept specs first and in the generator prompt, History diff, flaky retry that keeps an interrupted first failure, digest-matched self-heal with approval, eval harness v1 |
| 4 | done | #8 | Standard mode with adaptive rounds (8 specs per round, gate, reserved analysis calls), OpenAPI smoke with origin-bound `api_get` and per-origin approval, visual regression with approved baselines, `verdict export` to `.spec.ts`, `verdict mcp` with root and origin grants, CLI exit codes with `--fail-on`, desktop Standard mode, approval dialog and baseline review, eval harness v2 (`openapi`, `visual`, `exit-codes` scenarios) |
| 5 | done | #9 | SAST rules with a seeded fixture and safe look-alikes, response-header and CORS rules, opt-in dependency audit with per-registry consent and a hardened spawn, LLM verification of low-confidence findings, partial security score, four-weight health score with a scorer-produced breakdown, scanner summary persisted for reload, CLI `--allow-audit-registry`, desktop security view and consent dialog, eval `scanner` and `scanner-quick` |
| 6 | done | #10 | Six Deep-mode probes; loopback scope enforced by the probe runner, SafeHttpClient and NetworkPolicy; per-run native shell confirmation for attached/reused desktop targets, launch-flag authority for MCP; fixture and hardened-twin evaluation scenarios. |
| 7 | done | #11 | Desktop end-to-end flows on Windows and Ubuntu, NSIS and AppImage bundles with a pinned Node runtime, packaged smoke (managed refusal without Node, attach run), release-build debug-port check, tag-triggered draft release, first-run provisioning, trust and consent history, shell-mediated redacted report sharing, ADR-0009, demo recording |

## Known follow-ups

- Phase 2 real-model acceptance (Quick run under 5 min with a pinned local model, calibration accuracy over 5 runs, `pnpm probe:providers` against LM Studio, llama.cpp and vLLM) has not been measured: no local model server was available. All provider behaviour is covered by recorded-mock contract tests.
- Phase 3 LLM analysis quality (the analyzer's findings, critic outcomes and patch `applies` rate) is covered only by recorded-mock tests: the `llm-detection` eval scenario was skipped because no model provider was available. Every LLM-free scenario (`catalog-econnrefused`, `server-location`, `history-diff`, `flaky`, `heal-a`, `heal-b`) passes.
- A result whose retry the run interrupted is stored as attempt 1's failure, but `retryInterrupted` is not persisted or shown: the test detail view cannot tell it apart from a plain failure.

- Phase 4 `standard-adaptive` and `llm-detection` eval scenarios were skipped: no model provider was available. Every other scenario (`openapi`, `openapi-attach`, `visual`, `exit-codes` and the Phase 3 ones) passes.
- Phase 5 LLM verification quality is covered only by recorded-mock tests: no model provider was available for a real-model run.
- Audit consent is keyed by registry origin, not the full registry URL; a project on a multi-tenant registry host can change the path without a new consent (threat model T6).
- The scanner does not read `.vue`, `.svelte` or `.html` files or ignored build folders (`out/`, `vendor/`, ...); config files over 1 MB are skipped without marking the scan incomplete; `setTimeout` with a string argument has no rule.
- A secret assigned to a name that does not look like a credential (for example a webhook URL in `slackHook`) can reach the verifier excerpt; `.env` files outside workspace packages are not added to the redactor.
- The Windows CI test step takes close to 10 minutes since Phase 5; its timeout is 20 minutes. Splitting `test:ts` per project would shorten it.
- The OpenAPI approval checklist rows show the operationId instead of the summary and "uses example or default values" instead of concrete values: the wire entry does not carry them.
- Adaptive round rows show generic drop reasons; per-spec reasons and per-round call counts are not on the wire.
- "Keep current baseline" in the visual review is not persisted (session only).
- The new UI methods (`engine.run.openapiApproval.answer`, `engine.openapi.approvals.*`, `engine.visual.*`) are exercised only against the demo backend in the desktop tests; the real engine is exercised through `engine --stdio` in the eval scenarios.
- The shell forwards raw sidecar stderr to its own console without redaction; only the published tail is redacted.
- One Windows database test timed out once in CI under load; keep the migration retry budget below the test timeout.
- Phase 6 probes were verified only against `fixtures/probe-app` and its hardened twin.
- Chromium ignored tested speculation-rule variants in subframes, `document.write` and cloned nodes; those variants were not patched.
- Encoded echoes (base64, percent-encoded, case-changed or split) of the probe password or session cookies are not redacted and can reach `verdict.db`.
- Listeners started by any process in the managed process tree count as owned by the run (by design).
- Probe browser hops use a 30 s timeout, bounded only by the probe phase budget.
- Phase 7 clean-VM acceptance is a manual run (`docs/release/vm-checklist.md`) that has not been recorded yet; CI installs the packaged app on hosted runners and covers managed refusal without Node and an attach run.
- The Linux end-to-end flows, the AppImage layout and the WebView2 debug-port check run only in CI.
- One-process CLI decisions (terminal answers for highlighted scripts or listener reuse, `--allow-*` session flags) are not recorded in the trust and consent history.
- The Chromium download does not use a proxy; behind a proxy, pre-install the browser and set `PLAYWRIGHT_BROWSERS_PATH`.
- A PATH entry that links to the bundled Node runtime from elsewhere is not detected as the bundled runtime.
- AppImage tool checksums are pinned from the first verified download; their publishers do not publish checksums.
