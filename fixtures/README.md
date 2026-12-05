# Fixtures

Standalone demo apps with seeded, labelled defects, used by the evaluation harness. They are not pnpm workspace members; each has its own lockfile. Install and build inside each folder with `pnpm install --ignore-workspace` and `pnpm build`. Every fixture has a `bugs.json` manifest: an array of `{ id, kind, path, detail }` where `kind` is `page_error`, `server_error`, `broken_link` or `a11y`. Seeded defects are isolated: none masks another or brings a second, unlisted one along (a seeded page error throws outside React's render, so it does not unmount the page or swap in the framework's error document).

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
