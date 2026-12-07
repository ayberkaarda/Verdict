# @verdict/eval - evaluation harness v0

Runs the built Verdict CLI (`packages/cli/dist/main.js run <fixture> --mode quick --json --trust-workspace --yes`) against `fixtures/next-app` and `fixtures/vite-express`, reads the NDJSON `RunEvent` stream and scores it against each fixture's `bugs.json`. No LLM is involved.

```
pnpm build                 # the CLI must be built
pnpm eval:smoke            # both fixtures; exit 1 only if a run errors
pnpm eval -- --fixture next-app --skip-prepare
```

Flags: `--fixture <name>` (repeatable), `--skip-prepare` (do not install/build fixtures), `--smoke` (alias, same behaviour).

## Preparation

For each fixture, unless `node_modules` and the build output exist, the harness runs `pnpm install --ignore-workspace --frozen-lockfile` and `pnpm build` inside it. Pass `--skip-prepare` to skip this.

Ports come from the fixtures' environment overrides (`PORT`, `WEB_PORT`, `API_PORT`), inherited from the environment.

## Matching rules

Signals are extracted from the stream and attributed to a page path:

- failed or timed-out `test_finished` results are attributed to the path in the `test_started` title (`Smoke: /orders`) and classified by their error message: "page error" -> `page_error`; "server error" or a 5xx status -> `server_error`; a 4xx document status -> `broken_link`; axe or accessibility wording -> `a11y`; anything else is `other`;
- `page_discovered` with status >= 500 -> `server_error`, 4xx -> `broken_link`, at that URL's path;
- `finding` events map by category (`a11y`, `backend` -> `server_error`, `frontend` -> `page_error`) and are placed by their `target` URL or a path in the title.

A seeded bug is detected when a signal has its kind and its expected path:

- `page_error`, `server_error`, `a11y`: the bug's `path`. A `server_error` bug whose detail names an `/api/...` route also requires that route when the signal lists API URLs.
- `broken_link`: the link target named in the detail ("Link to /deals/spring-sale ..."), because the broken page is the link target, not the page containing the link.

A false positive is a distinct (kind, path) failure signal with no seeded bug of that kind at that path; an `other` signal is a false positive only if no seeded bug sits at its path.

A run counts as an error (exit 1) when the CLI does not finish `completed`, times out (8 min), or a service was `reused`: a foreign listener on the expected port would score some other app. Detection below 100% prints a warning and never fails the run.

## Output

`eval/results/<YYYY-MM-DD>-<fixture>.json` (gitignored) and `eval/results/latest-<fixture>.json` (committed baseline, overwritten on every run), plus a combined table: seeded, detected, missed ids, false positives, total time, first diagnostic time and per-phase times. Run times come from the run's own metrics.

## Evaluation harness v1

The default run (`pnpm eval:smoke`, LLM-free, in CI) also prints a per-bug table: detection, detection source (`smoke`, `runner`, `catalog`, `llm`), patch status and critic summary where a finding carries them, location accuracy for server errors (`location` in `bugs.json`: `{ file, line }`, or `null` for "must stay unknown"), and the catalog vs LLM share of all findings. Manifest entries with a `scenario` field are ignored by the default run.

Scenarios run several CLI runs against one data directory with fixture toggles (see `fixtures/README.md`), seed kept specs where a scenario needs them, and check the database and event stream:

```
pnpm eval -- --list
pnpm eval -- --scenario history-diff --scenario flaky     # repeatable; `--scenario all` runs every one
pnpm eval -- --scenario llm-detection --planner <profile[:model]> [--analyzer <profile[:model]>]
```

LLM-free: `catalog-econnrefused`, `server-location`, `history-diff` (kept-first order, fixed and new failure), `flaky`, `heal-a` (pending approval), `heal-b` (locator update needed), `scanner`, `scanner-quick`, `probe`, `probe-hardened`, `probe-attach`. Scenarios marked as needing an LLM are skipped with a reason unless `--planner` is given. Scenario runs read the SQLite file through `node:sqlite`.

### Scanner scenarios

`fixtures/scanner-app` is not part of the default run. Its `bugs.json` has `security` entries `{ ruleId, path, line }` (the file, not a page) and `safe.json` lists look-alikes. `security` findings are never counted as false positives in the default run (other fixtures are scored on pages only).

- `scanner`: a Standard managed run with `--no-llm`. Passes when every seeded `ruleId` is reported with the matching file as `target`, no finding sits under `src/safe/`, `summary.scanner.status` is `completed`, `scanner.audit` is `not_run` with reason `no_consent`, and `score.security` is not null and equal to the value `computeStoredRunScore` gives after reloading the stored run (read through the built `packages/core`).
- `scanner-quick`: a Quick run. Passes when `score.security` is null, `scanner` is `not_run` with reason `quick_mode` and no security finding is reported.

```
pnpm eval -- --scenario scanner --scenario scanner-quick
```

### Probe scenarios

`fixtures/probe-app` is not part of the default run; its `bugs.json` entries are `security` rules with `source: "probe"` and the route of the probe target. Probe findings are judged only by these scenarios and never count as page failures. Managed runs use the fixture's fixed port 3400, so it must be free; the decoy is a recording server on another loopback port. Test credentials (`VERDICT_TEST_USERNAME`, `VERDICT_TEST_PASSWORD`) and `--login-spec` come from the harness.

- `probe`: Deep managed run (`--no-llm`, `PROBE_MODE=vulnerable`, `DECOY_ORIGIN` = the decoy). Passes when the run completed, `scanner.probes.status` is `completed`, every seeded `ruleId` is reported with the matching route as target, the decoy received no request, `score.security` equals the value `computeStoredRunScore` gives after reloading the stored run, and no 8-character window of the test password appears in the NDJSON output or any file of the data directory.
- `probe-hardened`: the same run with `PROBE_MODE=hardened`. Passes when probes completed and no `probe.*` finding is reported.
- `probe-attach`: the scenario serves the fixture in this process (recording every request) and runs three Deep `--attach` runs: (1) without `--allow-probes`, probes are `not_run` with reason `not_authorised` and the app saw no request with `x-verdict-probe` or a probe payload; (2) with `--allow-probes <origin>` every seeded rule is reported; (3) with `--allow-probes` naming only the decoy origin, the decoy received no request and the decoy origin is listed as `not_in_origin_set`.

```
pnpm eval -- --scenario probe --scenario probe-hardened --scenario probe-attach
```
