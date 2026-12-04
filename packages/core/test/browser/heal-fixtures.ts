import { html, page, startServer, type TestServer } from './servers.js';

// Pages for flaky retry and self-heal (SPEC §9.1, §9.2). `/profile` is the page a kept spec last
// passed on; the variants change it the way a later revision of the app might:
// - `/profile-renamed`: the save button's label is renamed, its test id kept (heal);
// - `/profile-lookalike`: the test id is removed as well and a look-alike button is added (no heal);
// - `/profile-twins`: two buttons carry the old test id (ambiguous, no heal);
// - `/profile-placeholder`: the nickname field's placeholder changes, label and name kept (heal).
// - `/profile-crowd?n=<n>`: the renamed button first, `n` unrelated buttons, then a second button
//   with the old test id (ambiguous only when every candidate is examined).
// `/ident?id=<test id>&name=<label>` serves the nickname form with one button of that test id and
// label, for fingerprints whose identifiers are truncated or redacted.
// `/flaky?key=<k>` serves a page without its button on the first request per key only;
// `/broken` never has the button.
// `/fresh?key=<k>` leaves a cookie and a localStorage sentinel on its first request per key and has
// no button then; later it shows the button only to a browser context carrying neither sentinel,
// so a retry passes only in a fresh context.

function profile(placeholder: string, buttons: string[]): string {
  return page(
    'Account',
    [
      '<h2>Profile</h2>',
      '<label for="nick">Nickname</label>',
      `<input id="nick" name="nick" placeholder="${placeholder}">`,
      ...buttons,
      '<p data-testid="status">Not saved</p>',
      '<script>',
      "const out = document.querySelector('[data-testid=status]');",
      "for (const button of document.querySelectorAll('button')) button.addEventListener('click', () => { out.textContent = 'Saved ' + document.getElementById('nick').value; });",
      '</script>',
    ].join('\n'),
  );
}

const SAVE = '<button type="button" data-testid="save-profile">Save profile</button>';

export async function startHealApp(): Promise<TestServer> {
  const flakyHits = new Map<string, number>();
  const freshHits = new Map<string, number>();
  return startServer({
    '/profile': (_req, res) => {
      html(res, profile('Your nickname', [SAVE]));
    },
    '/profile-renamed': (_req, res) => {
      html(
        res,
        profile('Your nickname', [
          '<button type="button" data-testid="save-profile">Store profile</button>',
        ]),
      );
    },
    '/profile-lookalike': (_req, res) => {
      html(
        res,
        profile('Your nickname', [
          '<button type="button">Store profile</button>',
          '<button type="button">Save profile copy</button>',
        ]),
      );
    },
    '/profile-twins': (_req, res) => {
      html(
        res,
        profile('Your nickname', [
          '<button type="button" data-testid="save-profile">Store profile</button>',
          '<button type="button" data-testid="save-profile">Keep profile</button>',
        ]),
      );
    },
    '/profile-crowd': (req, res) => {
      const n = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('n') ?? '0');
      const fillers = Array.from(
        { length: n },
        (_, index) => `<button type="button">Filler ${String(index + 1)}</button>`,
      );
      html(
        res,
        profile('Your nickname', [
          '<button type="button" data-testid="save-profile">Store profile</button>',
          ...fillers,
          '<button type="button" data-testid="save-profile">Keep profile</button>',
        ]),
      );
    },
    '/ident': (req, res) => {
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const id = (params.get('id') ?? '').replace(/[^A-Za-z0-9_-]/g, '');
      const name = (params.get('name') ?? '').replace(/[^A-Za-z0-9 ]/g, '');
      html(
        res,
        profile('Your nickname', [`<button type="button" data-testid="${id}">${name}</button>`]),
      );
    },
    '/profile-placeholder': (_req, res) => {
      html(res, profile('Pick a nickname', [SAVE]));
    },
    '/flaky': (req, res) => {
      const key = new URL(req.url ?? '/', 'http://localhost').searchParams.get('key') ?? '';
      const hits = (flakyHits.get(key) ?? 0) + 1;
      flakyHits.set(key, hits);
      html(
        res,
        page('Flaky', hits === 1 ? '<p>Loading</p>' : '<button type="button">Continue</button>'),
      );
    },
    '/fresh': (req, res) => {
      const key = new URL(req.url ?? '/', 'http://localhost').searchParams.get('key') ?? '';
      const hits = (freshHits.get(key) ?? 0) + 1;
      freshHits.set(key, hits);
      const cookie = `sentinel-${key}`;
      if (hits === 1) {
        res.setHeader('set-cookie', `${cookie}=1; Path=/`);
        html(
          res,
          page(
            'Fresh',
            `<p>Loading</p><script>localStorage.setItem(${JSON.stringify(cookie)}, '1');</script>`,
          ),
        );
        return;
      }
      if ((req.headers.cookie ?? '').includes(`${cookie}=1`)) {
        html(res, page('Fresh', '<p>Stale context: cookie kept</p>'));
        return;
      }
      html(
        res,
        page(
          'Fresh',
          [
            '<p id="state">Checking</p>',
            '<script>',
            `if (localStorage.getItem(${JSON.stringify(cookie)}) === null) {`,
            "  const button = document.createElement('button');",
            "  button.type = 'button';",
            "  button.textContent = 'Continue';",
            "  document.querySelector('main').append(button);",
            "  document.getElementById('state').textContent = 'Clean context';",
            "} else { document.getElementById('state').textContent = 'Stale context: storage kept'; }",
            '</script>',
          ].join('\n'),
        ),
      );
    },
    '/broken': (_req, res) => {
      html(res, page('Broken', '<p>Nothing to click</p>'));
    },
  });
}
