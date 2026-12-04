import { closedPortOrigin, html, page, startServer, type TestServer } from './servers.js';

// The seeded app the browser-stage tests run against. `SECRET` appears in a page error, a
// console error and a 500 body; it must never reach a result or an evidence file.

export const SECRET = 'verdict-seeded-secret-9f3c1a77';

export interface SeededApp {
  readonly app: TestServer;
  /** Another loopback port; never in the OriginSet. */
  readonly foreign: TestServer;
  /** In the OriginSet, but nothing listens there (transport failures). */
  readonly deadOrigin: string;
  close(): Promise<void>;
}

const GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';

export async function startSeededApp(): Promise<SeededApp> {
  const foreign = await startServer({});
  const deadOrigin = await closedPortOrigin();
  const app = await startServer({
    '/': (_req, res) => {
      html(
        res,
        page(
          'Home',
          [
            '<p>Welcome to the seeded app.</p>',
            '<a href="/d1">d1</a>',
            '<a href="/d1#section">d1 again</a>',
            '<a href="/throws">throws</a>',
            '<a href="/console">console</a>',
            '<a href="/calls-500">calls 500</a>',
            '<a href="/refused">refused</a>',
            '<a href="/axe-bad">axe</a>',
            '<a href="/login">login</a>',
            '<a href="/logout">logout</a>',
            '<a href="/report.pdf">pdf</a>',
            '<a href="mailto:someone@example.test">mail</a>',
            `<a href="${foreign.origin}/elsewhere">foreign</a>`,
            `<img alt="pixel" src="${foreign.origin}/pixel.gif">`,
          ].join('\n'),
        ),
      );
    },
    '/d1': (_req, res) => {
      html(res, page('D1', '<a href="/d2">d2</a>'));
    },
    '/d2': (_req, res) => {
      html(res, page('D2', '<a href="/d3">d3</a>'));
    },
    '/d3': (_req, res) => {
      html(res, page('D3', '<p>too deep</p>'));
    },
    '/throws': (_req, res) => {
      html(res, page('Throws', `<script>throw new Error('boom ${SECRET}');</script>`));
    },
    '/console': (_req, res) => {
      html(res, page('Console', `<script>console.error('logged problem ${SECRET}');</script>`));
    },
    '/calls-500': (_req, res) => {
      html(res, page('Calls 500', "<script>fetch('/api/fail');</script>"));
    },
    '/calls-two-500': (_req, res) => {
      // Not linked from the home page: the crawler tests count the pages they reach.
      html(
        res,
        page(
          'Calls two 500s',
          "<script>fetch('/api/fail'); fetch('/api/fail'); fetch('/api/also-fails');</script>",
        ),
      );
    },
    '/late-500': (_req, res) => {
      // Not linked: the failing call starts while the first 2 s observation window is running,
      // after the page's load, so only a window of its own catches it.
      html(res, page('Late 500', "<script>setTimeout(() => fetch('/api/fail'), 2500);</script>"));
    },
    '/long-500': (_req, res) => {
      // The seeded secret straddles the 2 048-character URL display cap.
      html(
        res,
        page(
          'Long 500',
          `<script>const base = location.origin + '/api/fail?p=';
fetch(base + 'a'.repeat(2048 - base.length - 14) + '${SECRET}');</script>`,
        ),
      );
    },
    '/aria-secret': (_req, res) => {
      // Not linked: the secret is only in an accessible name; the page error makes the test fail.
      html(
        res,
        page(
          'Aria secret',
          `<button type="button" aria-label="Copy key ${SECRET}">Copy</button>` +
            "<script>setTimeout(() => { throw new Error('boom'); });</script>",
        ),
      );
    },
    '/split-output': (_req, res) => {
      // The seeded secret is split across two console messages and across two page errors.
      const [head, tail] = [SECRET.slice(0, 15), SECRET.slice(15)];
      html(
        res,
        page(
          'Split output',
          `<script>console.error('part ${head}'); console.error('${tail} end');
setTimeout(() => { throw new Error('first ${head}'); });
setTimeout(() => { throw new Error('${tail} second'); });</script>`,
        ),
      );
    },
    '/api/also-fails': (_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('unavailable');
    },
    '/api/fail': (_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`internal failure ${SECRET}`);
    },
    '/refused': (_req, res) => {
      html(res, page('Refused', `<script>fetch('${deadOrigin}/x').catch(() => {});</script>`));
    },
    '/axe-bad': (_req, res) => {
      html(
        res,
        `<!doctype html><html><head><title>Axe</title></head><body><img src="${GIF}"></body></html>`,
      );
    },
    '/login': (_req, res) => {
      html(
        res,
        page(
          'Login',
          '<label for="pw">Password</label><input id="pw" type="password" value="hunter2hunter2" ' +
            'style="display:block;width:400px;height:200px;background:#000;color:#000;border:0">',
        ),
      );
    },
    '/framed-login': (_req, res) => {
      // Not linked: the password field lives in a same-origin child frame.
      html(
        res,
        page(
          'Framed login',
          '<iframe title="login" src="/login-frame" style="width:600px;height:300px;border:0"></iframe>',
        ),
      );
    },
    '/login-frame': (_req, res) => {
      html(
        res,
        '<!doctype html><html lang="en"><head><title>Frame</title></head><body style="margin:0">' +
          '<label for="pw">Password</label><input id="pw" type="password" value="hunter2hunter2" ' +
          'style="display:block;width:400px;height:200px;background:#000;color:#000;border:0">' +
          '</body></html>',
      );
    },
    '/slow': () => {
      // Never answers: navigation hangs until cancelled.
    },
    '/logout': (_req, res) => {
      html(res, page('Logged out', ''));
    },
  });
  return {
    app,
    foreign,
    deadOrigin,
    close: async () => {
      await Promise.all([app.close(), foreign.close()]);
    },
  };
}
