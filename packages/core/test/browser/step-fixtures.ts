import type { IncomingMessage } from 'node:http';
import { html, page, startServer, type TestServer } from './servers.js';

// Pages for the interaction steps of the SpecRunner: a login form that posts and redirects, a
// widget page (select, keys, locator kinds, delayed and hidden elements), a client-side route
// change, and fields whose values must never reach a result or an evidence file.

export const USER_EMAIL = 'ada@example.test';
export const USER_PASSWORD = 'correct-horse-7Qx2';
export const WRONG_PASSWORD = 'wrong-staple-9Kz4';
export const ACCESS_KEY = 'ak-live-5Vb8Nq2Lm0';
export const SESSION_COOKIE = 'session';
export const SESSION_VALUE = 'signed-in';

async function formBody(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function signedIn(req: IncomingMessage): boolean {
  return (req.headers.cookie ?? '').includes(`${SESSION_COOKIE}=${SESSION_VALUE}`);
}

const LOGIN_FORM = [
  '<form method="post" action="/login">',
  '<label for="email">Email</label><input id="email" name="email" type="email" placeholder="you@example.test">',
  '<label for="pw">Password</label><input id="pw" name="password" type="password">',
  '<button type="submit">Sign in</button>',
  '</form>',
].join('\n');

const WIDGETS = [
  '<label for="size">Size</label>',
  '<select id="size"><option value="s">Small</option><option value="l">Large</option></select>',
  '<p data-testid="size-out">Nothing picked</p>',
  '<input id="q" placeholder="Search products" aria-label="Search">',
  '<p data-testid="key-out">No key</p>',
  '<button type="button" id="reveal">Reveal</button>',
  '<p id="late" hidden>Revealed text</p>',
  '<button type="button">Save</button><button type="button">Save draft</button>',
  '<p>Duplicate</p><p>Duplicate</p>',
  '<button type="button" style="display:none">Hidden action</button>',
  '<a href="/spa">Go to the app</a>',
  '<script>',
  "const out = document.querySelector('[data-testid=size-out]');",
  "document.getElementById('size').addEventListener('change', (e) => { out.textContent = 'Picked ' + e.target.value; });",
  "const keys = document.querySelector('[data-testid=key-out]');",
  "const q = document.getElementById('q');",
  "q.addEventListener('keydown', (e) => { if (e.key === 'Enter') keys.textContent = 'Searched ' + q.value; if (e.key === 'Escape') keys.textContent = 'Escaped'; });",
  "q.addEventListener('blur', () => { if (keys.textContent === 'No key') keys.textContent = 'Left the field'; });",
  "document.getElementById('reveal').addEventListener('click', () => setTimeout(() => { document.getElementById('late').hidden = false; }, 300));",
  '</script>',
].join('\n');

const SPA = [
  '<button type="button" id="next">Next step</button>',
  '<p data-testid="step">Step 1</p>',
  '<script>',
  "document.getElementById('next').addEventListener('click', () => setTimeout(() => {",
  "  history.pushState({}, '', '/spa/step-2?tab=b');",
  "  document.querySelector('[data-testid=step]').textContent = 'Step 2';",
  '}, 300));',
  '</script>',
].join('\n');

/** A text field (not `type=password`) that holds a credential, recognised by its `name`. */
const ACCESS_KEY_FORM = [
  '<label for="k">Access</label><input id="k" name="api_key" type="text">',
  '<button type="button" id="echo">Check</button>',
  '<p data-testid="echo-out"></p>',
  '<script>',
  "document.getElementById('echo').addEventListener('click', () => {",
  "  const value = document.getElementById('k').value;",
  "  document.querySelector('[data-testid=echo-out]').textContent = 'Checked ' + value;",
  "  console.error('rejected key ' + value);",
  '});',
  '</script>',
].join('\n');

/** A form that sends the password in the query string. */
const GET_FORM = [
  '<form method="get" action="/found">',
  '<label for="u">User</label><input id="u" name="user">',
  '<label for="p">PIN</label><input id="p" name="pin" type="password">',
  '<button type="submit">Find</button>',
  '</form>',
].join('\n');

export async function startStepApp(): Promise<TestServer> {
  return startServer({
    '/form': (_req, res) => {
      html(res, page('Sign in', LOGIN_FORM));
    },
    '/login': (req, res) => {
      void formBody(req).then((body) => {
        const password = body.get('password') ?? '';
        if (body.get('email') === USER_EMAIL && password === USER_PASSWORD) {
          res.writeHead(302, {
            location: '/dashboard',
            'set-cookie': `${SESSION_COOKIE}=${SESSION_VALUE}; Path=/; HttpOnly; SameSite=Lax`,
          });
          res.end();
          return;
        }
        // A careless app that echoes the rejected password into the page and the console.
        html(
          res,
          page(
            'Sign in failed',
            `<p>Rejected password ${password}</p><script>console.error('login failed for ${password}');</script>`,
          ),
          401,
        );
      });
    },
    '/dashboard': (req, res) => {
      html(
        res,
        signedIn(req)
          ? page('Dashboard', '<p data-testid="greeting">Welcome back, Ada</p>')
          : page('Dashboard', '<p data-testid="greeting">Signed out</p>'),
      );
    },
    '/widgets': (_req, res) => {
      html(res, page('Widgets', WIDGETS));
    },
    '/spa': (_req, res) => {
      html(res, page('App', SPA));
    },
    '/access': (_req, res) => {
      html(res, page('Access', ACCESS_KEY_FORM));
    },
    '/get-form': (_req, res) => {
      html(res, page('Find', GET_FORM));
    },
    '/found': (_req, res) => {
      html(res, page('Found', '<p>Results</p>'));
    },
    '/api/ping': (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
}
