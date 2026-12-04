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
