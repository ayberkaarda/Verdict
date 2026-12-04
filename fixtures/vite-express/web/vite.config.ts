import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const webPort = Number(process.env.WEB_PORT ?? 3200);
const apiPort = Number(process.env.API_PORT ?? 3201);
// VX_API_DOWN=1 points the proxy at a port nothing listens on (the api service counts as stopped),
// so every /api call fails with ECONNREFUSED in the web server's proxy log.
const deadPort = Number(process.env.VX_DEAD_API_PORT ?? 3299);
const proxy = { '/api': `http://127.0.0.1:${process.env.VX_API_DOWN === '1' ? deadPort : apiPort}` };

/** The client-side routes of src/App.tsx; every other page path is answered with 404. */
const APP_ROUTES = new Set(['/', '/items', '/report', '/profile']);

function isUnknownPage(req: IncomingMessage): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!(req.headers.accept ?? '').includes('text/html')) return false;
  const path = new URL(req.url ?? '/', 'http://fixture.invalid').pathname;
  if (path.startsWith('/api/') || path.startsWith('/@') || /\.[a-z0-9]+$/i.test(path)) return false;
  return !APP_ROUTES.has(path.replace(/\/+$/, '') || '/');
}

function sendNotFound(res: ServerResponse, html: string): void {
  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
}

/**
 * Like a real SPA host, unknown paths still get the app shell (which renders the not-found view)
 * but with HTTP 404 instead of the SPA fallback's 200, so a broken link is visible to crawlers.
 */
function notFoundStatus(): Plugin {
  return {
    name: 'fixture-not-found-status',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!isUnknownPage(req)) return next();
        readFile(resolve(server.config.root, 'index.html'), 'utf8')
          .then((raw) => server.transformIndexHtml(req.url ?? '/', raw))
          .then((html) => sendNotFound(res, html), next);
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!isUnknownPage(req)) return next();
        readFile(resolve(server.config.root, server.config.build.outDir, 'index.html'), 'utf8')
          .then((html) => sendNotFound(res, html), next);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), notFoundStatus()],
  server: { port: webPort, strictPort: true, host: '127.0.0.1', proxy },
  preview: { port: webPort, strictPort: true, host: '127.0.0.1', proxy },
});
