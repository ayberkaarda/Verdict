// eslint-disable-next-line no-restricted-imports -- test-only: the config file path for Vite
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HMR_SOURCES, devCsp, parseCsp, productionCsp } from '../dev-csp';

const tauriConfig = new URL('../src-tauri/tauri.conf.json', import.meta.url);
const production = productionCsp(tauriConfig);

describe('development CSP', () => {
  it('keeps every production directive and adds only the nonce and the HMR sources', () => {
    const dev = devCsp(production, 'abc123');
    expect(Object.keys(dev).sort()).toEqual(Object.keys(production).sort());
    for (const [name, sources] of Object.entries(production)) {
      const added = (dev[name] ?? '')
        .split(' ')
        .filter((source) => !sources.split(' ').includes(source));
      const allowed: Record<string, string[]> = {
        'script-src': ["'nonce-abc123'"],
        'style-src': ["'nonce-abc123'"],
        'connect-src': [...HMR_SOURCES],
      };
      expect(added, name).toEqual(allowed[name] ?? []);
    }
    const all = Object.values(dev).join(' ');
    expect(all).not.toContain('unsafe-inline');
    expect(all).not.toContain('unsafe-eval');
    expect(dev['default-src']).toBe("'self'");
    expect(dev['object-src']).toBe("'none'");
  });

  describe('the dev server', () => {
    let server: Awaited<ReturnType<typeof createServer>>;
    let base: string;

    beforeAll(async () => {
      server = await createServer({
        root: fileURLToPath(new URL('..', import.meta.url)),
        configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
        logLevel: 'silent',
        server: { port: 0, strictPort: false, hmr: false },
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (address === null || address === undefined || typeof address === 'string') {
        throw new Error('the dev server has no port');
      }
      base = `http://localhost:${String(address.port)}`;
    }, 60_000);

    afterAll(async () => {
      await server.close();
    });

    it('sends the development CSP and marks every injected inline script with its nonce', async () => {
      const response = await fetch(`${base}/`);
      expect(response.status).toBe(200);
      const header = response.headers.get('content-security-policy');
      expect(header).not.toBeNull();
      const policy = parseCsp(header ?? '');
      const nonce = /'nonce-([^']+)'/.exec(policy['script-src'] ?? '')?.[1];
      expect(nonce).toBeDefined();
      expect(policy).toEqual(devCsp(production, nonce ?? ''));

      const html = await response.text();
      const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
      expect(scripts.length).toBeGreaterThan(0);
      for (const tag of scripts) {
        const external = /\ssrc=/.test(tag);
        // Inline scripts need the nonce; external ones load from 'self'.
        if (!external) {
          expect(tag, tag).toContain(`nonce="${nonce ?? ''}"`);
        }
      }
      expect(html).toContain(`<meta property="csp-nonce" nonce="${nonce ?? ''}"`);
    }, 60_000);
  });
});
