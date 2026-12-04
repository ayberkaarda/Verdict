import { html, page, startServer, type TestServer } from './servers.js';

// Pages for flaky retry and self-heal (SPEC §9.1, §9.2). `/profile` is the page a kept spec last
// passed on; the variants change it the way a later revision of the app might:
// - `/profile-renamed`: the save button's label is renamed, its test id kept (heal);
// - `/profile-lookalike`: the test id is removed as well and a look-alike button is added (no heal);
// - `/profile-twins`: two buttons carry the old test id (ambiguous, no heal);
// - `/profile-placeholder`: the nickname field's placeholder changes, label and name kept (heal).
// `/flaky?key=<k>` serves a page without its button on the first request per key only;
// `/broken` never has the button.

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
    '/broken': (_req, res) => {
      html(res, page('Broken', '<p>Nothing to click</p>'));
    },
  });
}
