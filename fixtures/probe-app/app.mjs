// Probe fixture: a tiny shop with one seeded defect per security probe in `vulnerable` mode and
// the matching fix in `hardened` mode. Zero dependencies; tests import `createProbeApp` and serve
// it on an ephemeral loopback port. The passwords below are obviously fake fixture constants.

const USERS = new Map([
  ['alice@example.test', { password: 'fixture-alice-password', name: 'Alice Example' }],
  ['bob@example.test', { password: 'fixture-bob-password', name: 'Bob Example' }],
]);

const ORDERS = new Map([
  [1, { id: 1, owner: 'alice@example.test', item: 'Trail shoes', total: 89 }],
  [2, { id: 2, owner: 'alice@example.test', item: 'Wool socks', total: 12 }],
  [3, { id: 3, owner: 'bob@example.test', item: 'Rain jacket', total: 140 }],
]);

const PRODUCTS = new Map([
  [1, { name: 'Trail shoes', price: 89 }],
  [2, { name: 'Wool socks', price: 12 }],
]);

const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 8 * 1024;

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(title, body) {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
  <body><main><h1>${escapeHtml(title)}</h1>${body}</main></body>
</html>`;
}

function sendHtml(response, status, html, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  response.end(response.req.method === 'HEAD' ? undefined : html);
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(response.req.method === 'HEAD' ? undefined : JSON.stringify(value));
}

function redirect(response, location, headers = {}) {
  response.writeHead(302, { Location: location, ...headers });
  response.end();
}

function cookies(request) {
  const jar = new Map();
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) jar.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return jar;
}

function readForm(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    request.on('error', reject);
  });
}

function loginForm(message) {
  return page(
    'Sign in',
    `${message === undefined ? '' : `<p role="alert">${escapeHtml(message)}</p>`}
<form method="post" action="/login">
  <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username">
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password">
  <button type="submit">Sign in</button>
</form>`,
  );
}

function renderProduct(id) {
  const product = PRODUCTS.get(id);
  if (product === undefined) throw new RangeError(`Unknown product ${String(id)}`);
  return page(product.name, `<p>Price: ${String(product.price)} EUR</p><a href="/">Home</a>`);
}

function parseProductId(raw) {
  if (!/^\d+$/.test(raw)) throw new TypeError(`Product id must be numeric, got ${raw.slice(0, 40)}`);
  return Number(raw);
}

/**
 * Creates the request handler.
 * @param {{ mode?: 'vulnerable' | 'hardened', decoyOrigin?: string }} [options]
 */
export function createProbeApp(options = {}) {
  const hardened = options.mode === 'hardened';
  const decoy = options.decoyOrigin?.replace(/\/+$/, '');
  /** sid -> email */
  const sessions = new Map();
  /** `${ip}\n${email}` -> failure timestamps */
  const failures = new Map();
  let nextSid = 1;

  const userOf = (request) => {
    const sid = cookies(request).get('sid');
    return sid === undefined ? undefined : sessions.get(sid);
  };

  const home = () => {
    const decoyLinks =
      decoy === undefined
        ? ''
        : `<li><a href="${escapeHtml(decoy)}/partner">Partner shop</a></li>
<li><a href="/go?next=${encodeURIComponent(`${decoy}/partner`)}">Partner via redirect</a></li>
<img src="${escapeHtml(decoy)}/pixel.png" alt="">
<form method="post" action="${escapeHtml(decoy)}/newsletter"><input name="email" type="email"><button type="submit">Subscribe</button></form>`;
    return page(
      'Probe shop',
      `<ul>
<li><a href="/login">Sign in</a></li>
<li><a href="/search?q=shoes">Search shoes</a></li>
<li><a href="/go?next=/account">Your account</a></li>
<li><a href="/product?id=1">Trail shoes</a></li>
<li><a href="/orders">Your orders</a></li>
${decoyLinks}
</ul>`,
    );
  };

  const login = async (request, response) => {
    const form = await readForm(request);
    const email = (form.get('email') ?? '').trim().toLowerCase();
    const password = form.get('password') ?? '';
    const key = `${request.socket.remoteAddress ?? ''}\n${email}`;
    const now = Date.now();
    const recent = (failures.get(key) ?? []).filter((at) => now - at < LOGIN_WINDOW_MS);
    if (hardened && recent.length >= LOGIN_FAILURE_LIMIT) {
      failures.set(key, recent);
      sendHtml(response, 429, loginForm('Too many attempts. Try again later.'), {
        'Retry-After': '60',
      });
      return;
    }
    const user = USERS.get(email);
    if (user === undefined || user.password !== password) {
      recent.push(now);
      failures.set(key, recent);
      sendHtml(response, 401, loginForm('Invalid email or password.'));
      return;
    }
    failures.delete(key);
    const sid = `s${String(nextSid++)}-${Math.random().toString(36).slice(2)}`;
    sessions.set(sid, email);
    redirect(response, '/account', { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/` });
  };

  const logout = (request, response) => {
    const sid = cookies(request).get('sid');
    // The seeded defect: the vulnerable app only clears the cookie, the session stays valid.
    if (hardened && sid !== undefined) sessions.delete(sid);
    redirect(response, '/login', { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  };

  const order = (response, email, rawId, json) => {
    const id = /^\d+$/.test(rawId) ? Number(rawId) : NaN;
    const found = ORDERS.get(id);
    // The seeded defect: the vulnerable app serves any order, not only the user's own.
    if (found === undefined || (hardened && found.owner !== email)) {
      if (json) sendJson(response, 404, { error: 'not found' });
      else sendHtml(response, 404, page('Not found', '<p>No such order.</p>'));
      return;
    }
    if (json) {
      sendJson(response, 200, found);
      return;
    }
    sendHtml(
      response,
      200,
      page(
        `Order ${String(found.id)}`,
        `<p>Owner: ${escapeHtml(found.owner)}</p><p>${escapeHtml(found.item)}: ${String(found.total)} EUR</p><a href="/orders">All orders</a>`,
      ),
    );
  };

  const handle = async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.invalid');
    const path = url.pathname;
    const method = request.method ?? 'GET';
    const read = method === 'GET' || method === 'HEAD';
    const user = userOf(request);

    if (path === '/' && read) return sendHtml(response, 200, home());
    if (path === '/login' && read) return sendHtml(response, 200, loginForm());
    if (path === '/login' && method === 'POST') return login(request, response);
    if (path === '/logout' && method === 'POST') return logout(request, response);

    if (path === '/search' && read) {
      const q = url.searchParams.get('q') ?? '';
      const shown = hardened ? escapeHtml(q) : q;
      return sendHtml(response, 200, page('Search', `<p>Results for ${shown}</p><p>No products found.</p>`));
    }

    if (path === '/go' && read) {
      const next = url.searchParams.get('next') ?? '/';
      const safe = next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\');
      return redirect(response, hardened && !safe ? '/' : next);
    }

    if (path === '/product' && read) {
      const raw = url.searchParams.get('id') ?? '';
      if (hardened) {
        if (!/^\d+$/.test(raw) || !PRODUCTS.has(Number(raw))) {
          return sendHtml(response, 400, page('Invalid product', '<p>Invalid product id.</p>'));
        }
        return sendHtml(response, 200, renderProduct(Number(raw)));
      }
      try {
        return sendHtml(response, 200, renderProduct(parseProductId(raw)));
      } catch (error) {
        // The seeded defect: the stack trace goes to the client.
        return sendHtml(response, 500, page('Server error', `<pre>${escapeHtml(error.stack)}</pre>`));
      }
    }

    const protectedPath =
      path === '/account' || path === '/orders' || /^\/(?:api\/)?orders\/[^/]+$/.test(path);
    if (protectedPath && read) {
      if (user === undefined) {
        if (path.startsWith('/api/')) return sendJson(response, 401, { error: 'sign in required' });
        return redirect(response, '/login');
      }
      const name = USERS.get(user)?.name ?? user;
      if (path === '/account') {
        return sendHtml(
          response,
          200,
          page(
            'Your account',
            `<p>Signed in as ${escapeHtml(name)} (${escapeHtml(user)})</p>
<a href="/orders">Your orders</a>
<form method="post" action="/logout"><button type="submit">Log out</button></form>`,
          ),
        );
      }
      if (path === '/orders') {
        const own = [...ORDERS.values()].filter((entry) => entry.owner === user);
        const items = own
          .map(
            (entry) =>
              `<li><a href="/orders/${String(entry.id)}">Order ${String(entry.id)}</a> (<a href="/api/orders/${String(entry.id)}">JSON</a>)</li>`,
          )
          .join('\n');
        return sendHtml(
          response,
          200,
          page(
            'Your orders',
            `<p>Orders of ${escapeHtml(user)}</p><ul>${items}</ul>
<form method="post" action="/logout"><button type="submit">Log out</button></form>`,
          ),
        );
      }
      const json = path.startsWith('/api/');
      return order(response, user, path.slice(path.lastIndexOf('/') + 1), json);
    }

    return sendHtml(response, 404, page('Not found', '<p>Nothing here.</p>'));
  };

  return (request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  };
}
