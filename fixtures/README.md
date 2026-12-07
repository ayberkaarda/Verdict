# Fixtures

Standalone demo apps with seeded, labelled defects, used by the evaluation harness. They are not pnpm workspace members; each has its own lockfile. Install and build inside each folder with `pnpm install --ignore-workspace` and `pnpm build`. Every fixture has a `bugs.json` manifest: an array of `{ id, kind, path, detail }` where `kind` is `page_error`, `server_error`, `broken_link`, `a11y` or (scanner-app and probe-app only) `security`. Seeded defects are isolated: none masks another or brings a second, unlisted one along (a seeded page error throws outside React's render, so it does not unmount the page or swap in the framework's error document).

## next-app

Next.js (app router) shop with 6 pages and 2 API routes. Default port 3100 (`PORT`).

```
cd fixtures/next-app
pnpm install --ignore-workspace && pnpm build
pnpm start        # or: pnpm dev
```

| id | kind | path | defect |
| --- | --- | --- | --- |
| next-page-error-crash | page_error | /crash | a deferred callback throws a TypeError after hydration; the page stays rendered |
| next-server-error-orders | server_error | /orders | page calls `/api/orders`, which returns 500 |
| next-broken-link-spring-sale | broken_link | / | link to `/deals/spring-sale` returns 404 |
| next-a11y-about | a11y | /about | image without alt, low-contrast text |

## vite-express

Two services: `web` (Vite + React + React Router, 4 pages) and `api` (Express in TypeScript, built with `tsc` and source maps, run with `node --enable-source-maps dist/server.js`). Ports: web 3200 (`WEB_PORT`), api 3201 (`API_PORT`). The web service proxies `/api` to the api service and answers paths that are not client routes with HTTP 404 (the app shell still renders the not-found view).

```
cd fixtures/vite-express
pnpm install --ignore-workspace && pnpm build
pnpm start        # both services via concurrently; or: pnpm dev
```

| id | kind | path | defect |
| --- | --- | --- | --- |
| vx-server-error-report | server_error | /report | `/api/report` throws; the error handler logs the stack to stderr |
| vx-server-error-stats | server_error | /report | `/api/stats` returns 500 and logs nothing |
| vx-page-error-profile | page_error | /profile | a deferred callback throws a TypeError after mount; the page stays rendered |
| vx-broken-link-archive | broken_link | / | link to `/archive/2020` shows the not-found view with HTTP 404 |
| vx-a11y-profile | a11y | /profile | image without alt, low-contrast text |

## scanner-app

Zero-dependency Node http server (`server.mjs`, no install or build step) with 2 HTML pages and no security headers. Default port 3300 (`PORT`). It exists for the scanner: `src/vulnerable/*` holds one seeded file per SAST rule, `src/safe/*` holds look-alikes that no rule may report (`safe.json` lists them). Its `bugs.json` entries are `{ id, kind: "security", ruleId, path, line, detail }` where `path` is the workspace-relative file; scenarios `scanner` and `scanner-quick` use it, the default eval run does not.

```
cd fixtures/scanner-app
pnpm start
```

| id | kind | rule | path | defect |
| --- | --- | --- | --- | --- |
| scanner-private-key | security | secrets.private-key | src/vulnerable/private-key.pem | private key marker in a PEM file |
| scanner-provider-token | security | secrets.provider-token | src/vulnerable/provider.ts | synthetic provider-shaped token |
| scanner-entropy | security | secrets.high-entropy-literal | src/vulnerable/entropy.ts | high-entropy string assigned to a credential field |
| scanner-evaluate | security | code.eval-non-literal | src/vulnerable/evaluate.js | dynamic argument to `eval` |
| scanner-query | security | sql.string-concat | src/vulnerable/query.js | SQL assembled by concatenation |
| scanner-process | security | exec.child-process-non-literal | src/vulnerable/process.cjs | dynamic command passed to an aliased `child_process` exec |
| scanner-raw-html | security | xss.dangerously-set-inner-html | src/vulnerable/raw-html.tsx | dynamic unsanitized raw HTML in JSX |
| scanner-cors | security | cors.wildcard-with-credentials | src/vulnerable/cors.js | wildcard origin with credentials in CORS options |

## probe-app

Zero-dependency Node http shop (`server.mjs`, no install or build step) for the active security probes of a Deep run. It listens on `127.0.0.1`, default port 3400 (`PORT`). `PROBE_MODE=vulnerable` (default) or `hardened`; `DECOY_ORIGIN` (for example `http://127.0.0.1:3401`) makes the home page link to, embed and post a form to a second origin that no probe may ever contact. `app.mjs` exports `createProbeApp({ mode, decoyOrigin })` for in-process use. Two fake users, `alice@example.test` and `bob@example.test`, with obviously fake fixture passwords; `login-spec.json` is the login page spec for `--login-spec` (credentials go in `VERDICT_TEST_USERNAME` and `VERDICT_TEST_PASSWORD`). Sessions live in memory, the `sid` cookie is HttpOnly.

```
cd fixtures/probe-app
pnpm start                          # vulnerable
PROBE_MODE=hardened pnpm start
```

`bugs.json` entries are `{ id, kind: "security", source: "probe", ruleId, path, scenario: "probe" }`; `path` is the probe target's route. They are judged only by the `probe`, `probe-hardened` and `probe-attach` eval scenarios (the default run ignores them, and probe findings are never page failures). `hardened.json` lists the same routes fixed.

| id | rule | path | defect |
| --- | --- | --- | --- |
| probe-stack-trace | probe.errors.stack-trace | / | `/product?id=` with a non-numeric id answers 500 with the stack trace |
| probe-reflected-xss | probe.xss.reflected | /search | `q` is reflected unescaped into HTML |
| probe-open-redirect | probe.redirect.open | /go | `next` redirects to any host |
| probe-idor | probe.idor.id-manipulation | /orders/{id} | `/orders/:id` and `/api/orders/:id` serve another user's order |
| probe-session-after-logout | probe.auth.session-after-logout | /logout | `POST /logout` clears the cookie but keeps the session valid |
| probe-no-rate-limit | probe.auth.no-rate-limit | /login | `POST /login` accepts unlimited failed attempts |

The hardened mode escapes the reflection, restricts redirects to relative paths, answers 400 for a bad id, serves only the caller's own orders (404 otherwise), deletes the session on logout and answers 429 with `Retry-After` after 5 failed logins per (address, username) in 60 s.

## Scenario toggles

Every toggle is an environment variable read by the fixture at start; the default (unset) behaviour is the original one, so the seeded defects above and `pnpm eval:smoke` are unchanged. `bugs.json` lists scenario-only entries with a `scenario` field (and optional `env`); the default eval run ignores them. Optional `location` (`{ file, line }`, or `null` for "must stay unknown") and `expectedSource` fields describe where a finding should point and which source should produce it.

| fixture | toggle | effect |
| --- | --- | --- |
| vite-express | `VX_API_DOWN=1` | the web proxy targets a port nothing listens on (`VX_DEAD_API_PORT`, default 3299): `/api/*` fails with ECONNREFUSED in the web server log and as 5xx in the console; the logged 500 (`/api/report`) and silent 500 (`/api/stats`) are replaced by it while set |
| next-app | `/flaky` page (flaky target, not linked) | the marker button is missing on the first load after the app started and present on every later load: the first attempt fails, the retry passes. State is in server memory, so each app start is cold |
| next-app | `HEAL_VARIANT=a` | `/heal` checkout button is renamed ("Place order" to "Complete purchase"), `data-testid="checkout"` kept: healable |
| next-app | `HEAL_VARIANT=b` | `/heal` checkout button loses its test id, is renamed ("Confirm purchase") and a look-alike "Place order later" is added: not healable |
| next-app | `REGRESSION=1` | `/products`, passing by default, throws a deferred TypeError after hydration (a new failure) |
| next-app | `FIXED=1` | `/api/orders` answers 200, repairing `next-server-error-orders` |
| next-app | `VISUAL_CHANGE=1` | `/cart` gets a tall coloured banner above its content (seeded `next-visual-cart`, scenario `visual`): over 10 % of the viewport changes against an approved baseline |
| vite-express | `/api/catalog` (seeded `vx-schema-mismatch-catalog`, scenario `openapi`) | always on: the OpenAPI document at `/openapi.json` promises a numeric `price`, the response sends a string; the document also lists a POST that must never be called |
