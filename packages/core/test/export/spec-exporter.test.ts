import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Step, TestSpec } from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportRefusal, exportSpecs, renderSpec } from '../../src/export/index.js';
import { realpathNative } from '../../src/policy/path-policy.js';

const BASE_URL = 'http://127.0.0.1:3100';

function spec(steps: Step[], overrides: Partial<TestSpec> = {}): TestSpec {
  return {
    slug: 'export-test',
    title: 'Export test',
    category: 'smoke',
    priority: 'p1',
    requiresAuth: false,
    origin: 'smoke',
    steps,
    ...overrides,
  };
}

describe('renderSpec', () => {
  it('renders navigation, key presses, and all locator kinds', () => {
    const source = renderSpec(
      spec([
        { action: 'goto', path: '/checkout' },
        { action: 'click', target: { by: 'role', role: 'button', name: 'Continue' } },
        { action: 'fill', target: { by: 'label', text: 'Full name' }, value: 'Sam' },
        { action: 'select', target: { by: 'placeholder', text: 'Country' }, value: 'US' },
        { action: 'press', key: 'Tab' },
        { action: 'expect_visible', target: { by: 'role', role: 'heading' } },
        { action: 'expect_visible', target: { by: 'text', text: 'Order summary' } },
        { action: 'expect_text', target: { by: 'testid', id: 'total' }, text: '$123' },
      ]),
    );

    expect(source.slice(source.indexOf('test("Export test"'))).toMatchInlineSnapshot(`
      "test("Export test", async ({ page }) => {
        await page.goto("/checkout", { waitUntil: 'load', timeout: 5_000 });
        const target2 = await resolveActionTarget(page.getByRole("button", { name: "Continue", exact: true }));
        await target2.locator.click({ timeout: target2.timeout });
        const target3 = await resolveActionTarget(page.getByLabel("Full name", { exact: false }), page.getByLabel("Full name", { exact: true }));
        await target3.locator.fill("Sam", { timeout: target3.timeout });
        const target4 = await resolveActionTarget(page.getByPlaceholder("Country", { exact: false }), page.getByPlaceholder("Country", { exact: true }));
        await target4.locator.selectOption("US", { timeout: target4.timeout });
        await page.keyboard.press("Tab");
        await expect(page.getByRole("heading").filter({ visible: true }).first()).toBeVisible();
        await expect(page.getByText("Order summary", { exact: false }).filter({ visible: true }).first()).toBeVisible();
        await expect(
          page.getByTestId("total").filter({ visible: true, hasText: "$123" }).first(),
        ).toBeVisible();
      });
      "
    `);
    expect(source).toContain('const visible = locator.filter({ visible: true });');
    expect(source).toContain('const exactVisible = exact?.filter({ visible: true });');
    expect(source).toContain('(await exactVisible.count()) === 1');
  });

  it('records errors, responses, and document status before navigation', () => {
    const source = renderSpec(
      spec([
        { action: 'goto', path: '/cart' },
        { action: 'expect_document_status', min: 200, max: 299 },
        { action: 'expect_no_page_errors', windowMs: 0 },
        { action: 'expect_no_console_errors', windowMs: 750 },
        { action: 'expect_no_server_errors', windowMs: 500 },
        { action: 'expect_response', urlPattern: '/api/cart?fresh=1', status: 204 },
      ]),
    );
    const navigation = source.indexOf('documentStatus = (await page.goto');
    const setup = source.slice(0, navigation);
    expect(setup).toContain("page.context().on('weberror'");
    expect(setup).toContain("page.context().on('console'");
    expect(setup).toContain("page.context().on('response'");
    expect(setup).toContain("message.type() === 'error' && message.args().length > 0");
    expect(setup).toContain('url.origin === appOrigin && status >= 500');
    expect(setup).toContain('responses.push({ status, url })');
    expect(setup).toContain('navigation.frame() === page.mainFrame()');
    expect(setup).toContain("page.on('load'");
    expect(setup).toContain('Math.max(start, loadedAt) + windowMs - Date.now()');
    expect(source.slice(navigation)).toMatchInlineSnapshot(`
      "documentStatus = (await page.goto("/cart", { waitUntil: 'load', timeout: 5_000 }))?.status() ?? documentStatus;
        if (documentStatus === null) throw new Error('No document response was recorded');
        expect(documentStatus).toBeGreaterThanOrEqual(200);
        expect(documentStatus).toBeLessThanOrEqual(299);
        expect(pageErrors, "Expected no page errors").toBe(0);
        await observeNoErrors(() => consoleErrors, 750, "Expected no console errors");
        await observeNoErrors(() => serverErrors, 500, "Expected no server errors");
        await expect
          .poll(
            () => responses.some(
              ({ status, url }) => status === 204 && matchesUrl(url, appOrigin, ["api","cart"], false, "fresh=1"),
            ),
            { timeout: 5_000 },
          )
          .toBe(true);
      });
      "
    `);
  });

  it('renders URL operations with whole segments, literal queries, and origin checks', () => {
    const source = renderSpec(
      spec([
        { action: 'wait_for_url', pattern: '/orders/*' },
        { action: 'expect_url', pattern: '/orders/**?sort=recent&next=*' },
        { action: 'expect_url', pattern: '/?' },
      ]),
    );
    expect(source).toContain('url.origin !== origin');
    expect(source).toContain('url.pathname.length + url.search.length > 2048');
    expect(source).toContain('url.search.slice(1) !== query');
    expect(source).toContain("part === '*' ? Boolean(actual[index]) : part === actual[index]");
    expect(source).toContain(
      'page.waitForURL((url) => matchesUrl(url, appOrigin, ["orders","*"], false, null)',
    );
    expect(source).toContain(
      'matchesUrl(new URL(page.url()), appOrigin, ["orders"], true, "sort=recent&next=*")',
    );
    expect(source).toContain('matchesUrl(new URL(page.url()), appOrigin, [], false, "")');
    expect(() => renderSpec(spec([{ action: 'expect_url', pattern: '/ord*ers' }]))).toThrow();
  });

  it('renders API-only tests with the request fixture and a status assertion', () => {
    const source = renderSpec(spec([{ action: 'api_get', path: '/api/cart', expectStatus: 200 }]));
    expect(source).toMatchInlineSnapshot(`
      "import { expect, test } from '@playwright/test';

      test("Export test", async ({ request }) => {
        const apiResponse1 = await request.get("/api/cart", { timeout: 5_000 });
        expect(apiResponse1.status()).toBe(200);
      });
      "
    `);
  });

  it('escapes user strings and preserves literal interpolation syntax', () => {
    const tricky = 'quotes "\' backtick ` backslash \\ and\n${literalExpression()}';
    const source = renderSpec(
      spec(
        [
          { action: 'fill', target: { by: 'label', text: tricky }, value: tricky },
          { action: 'expect_text', target: { by: 'testid', id: tricky }, text: tricky },
        ],
        { title: tricky },
      ),
    );
    const quoted = JSON.stringify(tricky);
    expect(source).toContain(`test(${quoted}, async`);
    expect(source).toContain(`page.getByLabel(${quoted}, { exact: false })`);
    expect(source).toContain(`.fill(${quoted},`);
    expect(source).toContain(`page.getByTestId(${quoted})`);
    expect(source).toContain(`hasText: ${quoted}`);
    expect(source).not.toContain(tricky);
    expect(source).not.toContain('process.env.');
    expect(() => renderSpec(spec([{ action: 'goto', path: '//other.test/' }]))).toThrow();
  });

  it('keeps ${NAME} fill values literal instead of reading the host environment', () => {
    const source = renderSpec(
      spec([
        { action: 'fill', target: { by: 'label', text: 'Email' }, value: '${CHECKOUT_EMAIL}' },
        { action: 'fill', target: { by: 'label', text: 'Comment' }, value: '${GITHUB_TOKEN}' },
      ]),
    );
    expect(source).not.toContain('process.env');
    expect(source).not.toContain('requireSecret');
    expect(source).toContain('.fill("${CHECKOUT_EMAIL}",');
    expect(source).toContain('.fill("${GITHUB_TOKEN}",');
  });

  it('reads detectable credential literals from generated VERDICT_ names only', () => {
    const password = 'demo-credential-57';
    const source = renderSpec(
      spec(
        [
          { action: 'fill', target: { by: 'testid', id: 'confirm-input' }, value: password },
          { action: 'fill', target: { by: 'label', text: 'Password' }, value: password },
          { action: 'fill', target: { by: 'label', text: 'Password' }, value: '' },
        ],
        { slug: 'aws-secret-access-key' },
      ),
    );
    expect(source.match(/process\.env\.VERDICT_AWS_SECRET_ACCESS_KEY_FILL_2\b/g)).toHaveLength(2);
    expect(source).toContain('await target3.locator.fill("", { timeout: target3.timeout });');
    expect(source).not.toContain(password);
    const names = [...source.matchAll(/process\.env\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    for (const name of names) expect(name).toMatch(/^VERDICT_[A-Z0-9_]+_FILL_\d+(?:_\d+)?$/);
  });

  it('maps the login form of an auth spec to the CLI credential variables', () => {
    const source = renderSpec(
      spec(
        [
          { action: 'goto', path: '/login' },
          { action: 'fill', target: { by: 'label', text: 'Email' }, value: 'sam@example.test' },
          { action: 'fill', target: { by: 'label', text: 'Password' }, value: 'hunter-22' },
          { action: 'click', target: { by: 'role', role: 'button', name: 'Sign in' } },
        ],
        { category: 'auth' },
      ),
    );
    expect(source).toContain(
      'requireSecret(process.env.VERDICT_TEST_USERNAME, "VERDICT_TEST_USERNAME")',
    );
    expect(source).toContain(
      'requireSecret(process.env.VERDICT_TEST_PASSWORD, "VERDICT_TEST_PASSWORD")',
    );
    expect(source).not.toContain('sam@example.test');
    expect(source).not.toContain('hunter-22');
  });

  it('refuses api_get steps bound to an OpenAPI response schema', () => {
    const bound = spec([
      {
        action: 'api_get',
        path: '/api/catalog',
        expectStatus: 200,
        schemaRef: 'http://127.0.0.1:4100#/paths/~1api~1catalog/get/responses/200',
      },
    ]);
    expect(exportRefusal(bound)).toMatch(/response schema/);
    expect(() => renderSpec(bound)).toThrow(/response schema/);
    expect(exportRefusal(spec([{ action: 'api_get', path: '/api/x', expectStatus: 200 }]))).toBe(
      null,
    );
  });
});

describe('exportSpecs', () => {
  let root: string;
  let outDir: string;

  beforeEach(async () => {
    root = await realpathNative(await mkdtemp(join(tmpdir(), 'verdict-export-test-')));
    outDir = join(root, 'output');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('writes deterministic sources and config with sanitized, unique file names', async () => {
    const steps: Step[] = [{ action: 'goto', path: '/' }];
    const specs = [
      spec(steps, { slug: '../ORDERS' }),
      spec(steps, { slug: '..\\orders' }),
      spec(steps, { slug: 'orders-2' }),
      spec(steps, { slug: 'Öß ❄' }),
      spec(steps, { slug: 'CON' }),
    ];
    const options = { baseUrl: `${BASE_URL}/?q="\`\${x}`, outDir };
    const result = await exportSpecs(specs, options);
    expect(result.files.map((file) => basename(file))).toEqual([
      'orders.spec.ts',
      'orders-2.spec.ts',
      'orders-2-2.spec.ts',
      'spec.spec.ts',
      'spec-con.spec.ts',
      'playwright.config.ts',
    ]);
    expect(result.files.map((file) => dirname(file))).toEqual(result.files.map(() => outDir));
    expect(await readdir(root)).toEqual(['output']);
    expect((await readdir(outDir)).sort()).toEqual(
      result.files.map((file) => basename(file)).sort(),
    );
    for (const [index, testSpec] of specs.entries()) {
      const file = result.files[index];
      if (file === undefined) throw new Error('Missing spec file');
      expect(await readFile(file, 'utf8')).toBe(renderSpec(testSpec));
    }
    expect(await readFile(join(outDir, 'playwright.config.ts'), 'utf8')).toBe(
      [
        "import { defineConfig } from '@playwright/test';",
        '',
        'export default defineConfig({',
        '  use: {',
        `    baseURL: ${JSON.stringify(options.baseUrl)},`,
        '    headless: true,',
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    expect(await exportSpecs(specs, options)).toEqual(result);
    expect(result.skipped).toEqual([]);
  });

  it('lists refused specs as skipped and writes no file for them', async () => {
    const result = await exportSpecs(
      [
        spec([{ action: 'goto', path: '/' }], { slug: 'home' }),
        spec(
          [
            {
              action: 'api_get',
              path: '/api/catalog',
              expectStatus: 200,
              schemaRef: 'http://127.0.0.1:4100#/paths/~1api~1catalog/get/responses/200',
            },
          ],
          { slug: 'api-catalog' },
        ),
      ],
      { baseUrl: BASE_URL, outDir },
    );
    expect(result.files.map((file) => basename(file))).toEqual([
      'home.spec.ts',
      'playwright.config.ts',
    ]);
    expect(result.skipped).toEqual([
      { slug: 'api-catalog', reason: expect.stringMatching(/response schema/) as unknown },
    ]);
    expect((await readdir(outDir)).sort()).toEqual(['home.spec.ts', 'playwright.config.ts']);
  });

  it('refuses redirected output directories, including ancestors of a new directory', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, outDir, process.platform === 'win32' ? 'junction' : 'dir');
    for (const target of [outDir, join(outDir, 'nested')]) {
      await expect(exportSpecs([], { baseUrl: BASE_URL, outDir: target })).rejects.toThrow(
        'redirected',
      );
    }
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a redirected target before writing any specs', async () => {
    const outside = join(root, 'outside');
    await mkdir(outDir);
    await mkdir(outside);
    const target = join(outDir, 'playwright.config.ts');
    await symlink(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(
      exportSpecs([spec([{ action: 'goto', path: '/' }])], { baseUrl: BASE_URL, outDir }),
    ).rejects.toThrow('redirected');
    expect(await readdir(outDir)).toEqual(['playwright.config.ts']);
    expect(await readdir(outside)).toEqual([]);
  });

  it('replaces a hard-linked file without changing its outside counterpart', async () => {
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'outside contents');
    await mkdir(outDir);
    await link(outside, join(outDir, 'export-test.spec.ts'));
    const testSpec = spec([{ action: 'goto', path: '/' }]);
    await exportSpecs([testSpec], { baseUrl: BASE_URL, outDir });
    expect(await readFile(outside, 'utf8')).toBe('outside contents');
    expect(await readFile(join(outDir, 'export-test.spec.ts'), 'utf8')).toBe(renderSpec(testSpec));
  });
});
