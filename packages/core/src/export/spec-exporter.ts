import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  parseUrlPattern,
  StepSchema,
  URL_CANDIDATE_MAX_LENGTH,
  type Locator,
  type Step,
  type TestSpec,
} from '@verdict/shared';
import { loginSpecFromTestSpec } from '../auth/bootstrap.js';
import { EvidenceWriter } from '../browser/evidence.js';
import { looksLikeSecretFieldText } from '../browser/fill-secrets.js';
import { hasExactVariant, locatorText } from '../browser/locators.js';
import { realpathNative } from '../policy/path-policy.js';
import { createRedactor } from '../security/redactor.js';

const CONFIG_NAME = 'playwright.config.ts';
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * The variables `verdict run` reads the test credentials from (packages/cli/src/auth.ts). An
 * exported login form reads the same ones, so one CI secret pair serves both runners.
 */
export const EXPORT_USERNAME_VARIABLE = 'VERDICT_TEST_USERNAME';
export const EXPORT_PASSWORD_VARIABLE = 'VERDICT_TEST_PASSWORD';

/** A spec `exportSpecs` did not write, and why. */
export interface SkippedExport {
  readonly slug: string;
  readonly reason: string;
}

export interface ExportResult {
  /** Absolute paths of the written specs, in input order, followed by the config path. */
  readonly files: string[];
  readonly skipped: SkippedExport[];
}

const literal = (value: string): string => JSON.stringify(value);

function slugForFile(slug: string): string {
  const ascii = slug.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const name = ascii.slice(0, 80).replace(/^-+|-+$/g, '') || 'spec';
  return DEVICE_NAME.test(name) ? `spec-${name}` : name;
}

function renderLocator(target: Locator, exact = false): string {
  switch (target.by) {
    case 'role':
      return target.name === undefined
        ? `page.getByRole(${literal(target.role)})`
        : `page.getByRole(${literal(target.role)}, { name: ${literal(target.name)}, exact: true })`;
    case 'label':
      return `page.getByLabel(${literal(target.text)}, { exact: ${String(exact)} })`;
    case 'placeholder':
      return `page.getByPlaceholder(${literal(target.text)}, { exact: ${String(exact)} })`;
    case 'text':
      return `page.getByText(${literal(target.text)}, { exact: ${String(exact)} })`;
    case 'testid':
      return `page.getByTestId(${literal(target.id)})`;
  }
}

// Fill values become environment lookups only under names Verdict chooses, never names taken from
// the spec: a value such as `${NAME}` is typed literally, as the runner types it, so a generated
// spec cannot read an arbitrary variable of the machine that runs the export.
//  - The login form of an `auth` spec (the fields AuthBootstrap fills with the stored test
//    credentials) reads VERDICT_TEST_USERNAME and VERDICT_TEST_PASSWORD.
//  - Any other statically detectable credential literal reads
//    VERDICT_<SLUG>_FILL_<step>[_<n>]. The same value in an ordinary field reads it as well, so
//    the literal never appears in the file.
function fillEnvironment(spec: TestSpec, steps: readonly Step[]): ReadonlyMap<string, string> {
  const redactor = createRedactor({});
  const environment = new Map<string, string>();
  const usedNames = new Set<string>([EXPORT_USERNAME_VARIABLE, EXPORT_PASSWORD_VARIABLE]);
  // Only the targets matter, so any origin will do.
  const login = loginSpecFromTestSpec({ ...spec, steps: [...steps] }, 'http://localhost');
  if (login !== null) {
    for (const step of steps) {
      if (step.action !== 'fill' || step.value === '' || environment.has(step.value)) continue;
      if (step.target === login.password) environment.set(step.value, EXPORT_PASSWORD_VARIABLE);
      else if (step.target === login.username) {
        environment.set(step.value, EXPORT_USERNAME_VARIABLE);
      }
    }
  }
  for (const [index, step] of steps.entries()) {
    if (step.action !== 'fill' || step.value === '' || environment.has(step.value)) continue;
    if (
      looksLikeSecretFieldText(locatorText(step.target)) ||
      redactor.redact(step.value) !== step.value
    ) {
      const stem = `VERDICT_${slugForFile(spec.slug).toUpperCase().replaceAll('-', '_')}_FILL_${String(index + 1)}`;
      let name = stem;
      for (let n = 2; usedNames.has(name); n += 1) name = `${stem}_${String(n)}`;
      environment.set(step.value, name);
      usedNames.add(name);
    }
  }
  return environment;
}

/**
 * Why `spec` cannot be exported faithfully, or null. An `api_get` step with a `schemaRef` is bound
 * to a service origin and checks the body against that OpenAPI response schema; the schema is
 * not part of the spec, so an export would reduce it to a status check that passes on any 200
 * body. Such specs are refused rather than exported weaker than the run that produced them.
 */
export function exportRefusal(spec: TestSpec): string | null {
  const bound = spec.steps.some(
    (step) => step.action === 'api_get' && step.schemaRef !== undefined,
  );
  return bound
    ? 'api_get step validates an OpenAPI response schema, which a standalone Playwright test cannot reproduce'
    : null;
}

const resolveActionTarget = `async function resolveActionTarget(locator: Locator, exact?: Locator) {
  const deadline = Date.now() + 5_000;
  const visible = locator.filter({ visible: true });
  await visible.first().waitFor({ state: 'visible', timeout: 5_000 });
  const count = await visible.count();
  if (count <= 1) return { locator: visible, timeout: Math.max(1, deadline - Date.now()) };
  const exactVisible = exact?.filter({ visible: true });
  if (exactVisible && (await exactVisible.count()) === 1) {
    return { locator: exactVisible, timeout: Math.max(1, deadline - Date.now()) };
  }
  throw new Error(\`Expected one visible element, found \${count}\`);
}`;

const matchesUrl = `function matchesUrl(
  url: URL,
  origin: string,
  segments: readonly string[],
  rest: boolean,
  query: string | null,
): boolean {
  if (url.origin !== origin || url.pathname.length + url.search.length > ${String(URL_CANDIDATE_MAX_LENGTH)}) {
    return false;
  }
  if (query !== null && url.search.slice(1) !== query) return false;
  const actual = url.pathname === '/' ? [] : url.pathname.slice(1).split('/');
  if (actual.length < segments.length || (!rest && actual.length !== segments.length)) {
    return false;
  }
  return segments.every((part, index) => (part === '*' ? Boolean(actual[index]) : part === actual[index]));
}`;

const requireSecret = `function requireSecret(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(\`Set \${name} before running this test\`);
  return value;
}`;

function matchExpression(url: string, pattern: string): string {
  const parsed = parseUrlPattern(pattern);
  if (!parsed.ok) throw new Error(`Invalid URL pattern: ${parsed.error}`);
  const { segments, rest, query } = parsed.pattern;
  const parts = segments.map((part) => (part.kind === 'any' ? '*' : part.value));
  return `matchesUrl(${url}, appOrigin, ${JSON.stringify(parts)}, ${String(rest)}, ${JSON.stringify(query)})`;
}

const observation = {
  expect_no_page_errors: ['pageErrors', 'Expected no page errors'],
  expect_no_console_errors: ['consoleErrors', 'Expected no console errors'],
  expect_no_server_errors: ['serverErrors', 'Expected no server errors'],
} as const;

function renderStep(
  step: Step,
  index: number,
  documentStatus: boolean,
  environment: ReadonlyMap<string, string>,
): string[] {
  switch (step.action) {
    case 'goto': {
      const goto = `await page.goto(${literal(step.path)}, { waitUntil: 'load', timeout: 5_000 })`;
      return documentStatus
        ? [`documentStatus = (${goto})?.status() ?? documentStatus;`]
        : [`${goto};`];
    }
    case 'click':
    case 'fill':
    case 'select': {
      const target = `target${String(index + 1)}`;
      const locator = renderLocator(step.target);
      const exact = hasExactVariant(step.target) ? `, ${renderLocator(step.target, true)}` : '';
      const resolve = `const ${target} = await resolveActionTarget(${locator}${exact});`;
      const options = `{ timeout: ${target}.timeout }`;
      if (step.action === 'click') return [resolve, `await ${target}.locator.click(${options});`];
      if (step.action === 'select') {
        return [
          resolve,
          `await ${target}.locator.selectOption(${literal(step.value)}, ${options});`,
        ];
      }
      const name = environment.get(step.value);
      const value =
        name === undefined
          ? literal(step.value)
          : `requireSecret(process.env.${name}, ${literal(name)})`;
      return [resolve, `await ${target}.locator.fill(${value}, ${options});`];
    }
    case 'press':
      return [`await page.keyboard.press(${literal(step.key)});`];
    case 'wait_for_url':
      return [
        `await page.waitForURL((url) => ${matchExpression('url', step.pattern)}, {`,
        "  waitUntil: 'load',",
        '  timeout: 5_000,',
        '});',
      ];
    case 'expect_url':
      return [
        'await expect',
        `  .poll(() => ${matchExpression('new URL(page.url())', step.pattern)}, { timeout: 5_000 })`,
        '  .toBe(true);',
      ];
    case 'expect_visible':
      return [
        `await expect(${renderLocator(step.target)}.filter({ visible: true }).first()).toBeVisible();`,
      ];
    case 'expect_text':
      return [
        'await expect(',
        `  ${renderLocator(step.target)}.filter({ visible: true, hasText: ${literal(step.text)} }).first(),`,
        ').toBeVisible();',
      ];
    case 'expect_document_status':
      return [
        "if (documentStatus === null) throw new Error('No document response was recorded');",
        `expect(documentStatus).toBeGreaterThanOrEqual(${String(step.min)});`,
        `expect(documentStatus).toBeLessThanOrEqual(${String(step.max)});`,
      ];
    case 'expect_no_page_errors':
    case 'expect_no_console_errors':
    case 'expect_no_server_errors': {
      const [count, message] = observation[step.action];
      return step.windowMs === 0
        ? [`expect(${count}, ${literal(message)}).toBe(0);`]
        : [`await observeNoErrors(() => ${count}, ${String(step.windowMs)}, ${literal(message)});`];
    }
    case 'expect_response':
      return [
        'await expect',
        '  .poll(',
        '    () => responses.some(',
        `      ({ status, url }) => status === ${String(step.status)} && ${matchExpression('url', step.urlPattern)},`,
        '    ),',
        '    { timeout: 5_000 },',
        '  )',
        '  .toBe(true);',
      ];
    case 'api_get': {
      const response = `apiResponse${String(index + 1)}`;
      return [
        `const ${response} = await request.get(${literal(step.path)}, { timeout: 5_000 });`,
        `expect(${response}.status()).toBe(${String(step.expectStatus)});`,
      ];
    }
  }
}

/** Renders a standalone Playwright test from the DSL. */
export function renderSpec(spec: TestSpec): string {
  const refusal = exportRefusal(spec);
  if (refusal !== null) throw new Error(`Cannot export ${spec.slug}: ${refusal}`);
  const steps = spec.steps.map((step) => StepSchema.parse(step));
  const actions = new Set(steps.map((step) => step.action));
  const hasLocatorAction = actions.has('click') || actions.has('fill') || actions.has('select');
  const hasUrlAssertion =
    actions.has('wait_for_url') || actions.has('expect_url') || actions.has('expect_response');
  const hasDocumentStatus = actions.has('expect_document_status');
  const hasPageErrors = actions.has('expect_no_page_errors');
  const hasConsoleErrors = actions.has('expect_no_console_errors');
  const hasServerErrors = actions.has('expect_no_server_errors');
  const hasResponses = actions.has('expect_response');
  const hasWindow = steps.some((step) => 'windowMs' in step && step.windowMs > 0);
  const needsOrigin = hasUrlAssertion || hasServerErrors;
  const needsExpect = steps.some(
    (step) => step.action.startsWith('expect_') || step.action === 'api_get',
  );
  const environment = fillEnvironment(spec, steps);

  const imports = [...(needsExpect ? ['expect'] : []), 'test'];
  if (hasLocatorAction) imports.push('type Locator');
  const header = [`import { ${imports.join(', ')} } from '@playwright/test';`];
  if (hasLocatorAction) header.push('', resolveActionTarget);
  if (hasUrlAssertion) header.push('', matchesUrl);
  if (environment.size > 0) header.push('', requireSecret);

  const fixtures: string[] = [];
  if (steps.some((step) => step.action !== 'api_get')) fixtures.push('page');
  if (actions.has('api_get')) fixtures.push('request');
  if (needsOrigin) fixtures.push('baseURL');

  const setup: string[] = [];
  if (needsOrigin) {
    setup.push(
      "if (baseURL === undefined) throw new Error('Set use.baseURL in playwright.config.ts');",
      'const appOrigin = new URL(baseURL).origin;',
    );
  }
  if (hasDocumentStatus) setup.push('let documentStatus: number | null = null;');
  if (hasPageErrors) setup.push('let pageErrors = 0;');
  if (hasConsoleErrors) setup.push('let consoleErrors = 0;');
  if (hasServerErrors) setup.push('let serverErrors = 0;');
  if (hasResponses) setup.push('const responses: { status: number; url: URL }[] = [];');
  if (hasPageErrors) {
    setup.push("page.context().on('weberror', () => {", '  pageErrors += 1;', '});');
  }
  if (hasConsoleErrors) {
    setup.push(
      "page.context().on('console', (message) => {",
      "  if (message.type() === 'error' && message.args().length > 0) consoleErrors += 1;",
      '});',
    );
  }
  if (hasServerErrors || hasResponses || hasDocumentStatus) {
    setup.push(
      "page.context().on('response', (response) => {",
      '  const status = response.status();',
    );
    if (hasServerErrors || hasResponses) setup.push('  const url = new URL(response.url());');
    if (hasServerErrors) {
      setup.push('  if (url.origin === appOrigin && status >= 500) serverErrors += 1;');
    }
    if (hasResponses) {
      setup.push('  if (url.origin === appOrigin) responses.push({ status, url });');
    }
    if (hasDocumentStatus) {
      setup.push(
        '  const navigation = response.request();',
        "  if (!navigation.isNavigationRequest() || navigation.resourceType() !== 'document') return;",
        '  try {',
        '    if (navigation.frame() === page.mainFrame()) documentStatus = status;',
        '  } catch {',
        '    // Some requests, including service worker requests, have no frame.',
        '  }',
      );
    }
    setup.push('});');
  }
  if (hasWindow) {
    setup.push(
      'let loadedAt = 0;',
      "page.on('load', () => {",
      '  loadedAt = Date.now();',
      '});',
      '',
      'async function observeNoErrors(count: () => number, windowMs: number, message: string) {',
      '  const start = Date.now();',
      '  expect(count(), message).toBe(0);',
      '  const waitMs = Math.max(start, loadedAt) + windowMs - Date.now();',
      '  await new Promise<void>((resolve) => setTimeout(resolve, waitMs));',
      '  expect(count(), message).toBe(0);',
      '}',
    );
  }

  const body = [
    ...setup,
    ...(setup.length > 0 ? [''] : []),
    ...steps.flatMap((step, index) => renderStep(step, index, hasDocumentStatus, environment)),
  ];
  return [
    ...header,
    '',
    `test(${literal(spec.title)}, async (${fixtures.length > 0 ? `{ ${fixtures.join(', ')} }` : ''}) => {`,
    ...body.map((line) => (line === '' ? line : `  ${line}`)),
    '});',
    '',
  ].join('\n');
}

function renderConfig(baseUrl: string): string {
  return [
    "import { defineConfig } from '@playwright/test';",
    '',
    'export default defineConfig({',
    '  use: {',
    `    baseURL: ${literal(baseUrl)},`,
    '    headless: true,',
    '  },',
    '});',
    '',
  ].join('\n');
}

async function entryIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return undefined;
  }
}

async function checkOutputDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpathNative(path)) !== '') {
    throw new Error(`Export directory is redirected: ${path}`);
  }
}

async function prepareOutputDirectory(root: string): Promise<void> {
  // Check the closest existing ancestor before mkdir can create anything through a redirected path.
  let parent = root;
  while ((await entryIfPresent(parent)) === undefined) {
    const ancestor = dirname(parent);
    if (ancestor === parent) throw new Error(`Export directory has no existing ancestor: ${root}`);
    parent = ancestor;
  }
  await checkOutputDirectory(parent);
  await mkdir(root, { recursive: true });
  await checkOutputDirectory(root);
}

/**
 * Writes the exportable specs in input order and returns their absolute paths followed by the
 * config path; refused specs (see `exportRefusal`) are listed in `skipped` and not written.
 */
export async function exportSpecs(
  specs: readonly TestSpec[],
  options: { baseUrl: string; outDir: string },
): Promise<ExportResult> {
  const contents = new Map<string, string>();
  const skipped: SkippedExport[] = [];
  for (const spec of specs) {
    const reason = exportRefusal(spec);
    if (reason !== null) {
      skipped.push({ slug: spec.slug, reason });
      continue;
    }
    const slug = slugForFile(spec.slug);
    let name = `${slug}.spec.ts`;
    for (let n = 2; contents.has(name); n += 1) name = `${slug}-${String(n)}.spec.ts`;
    contents.set(name, renderSpec(spec));
  }
  contents.set(CONFIG_NAME, renderConfig(options.baseUrl));

  const root = resolve(options.outDir);
  await prepareOutputDirectory(root);
  const files = [...contents.keys()].map((name) => join(root, name));
  for (const file of files) {
    if (relative(root, file) !== basename(file)) {
      throw new Error(`Export path escapes outDir: ${file}`);
    }
    const entry = await entryIfPresent(file);
    if (
      entry !== undefined &&
      (!entry.isFile() || relative(file, await realpathNative(file)) !== '')
    ) {
      throw new Error(`Export target is redirected or is not a regular file: ${file}`);
    }
  }

  // Publish complete files by rename, so existing file handles and hard links are never written to.
  const writer = await EvidenceWriter.open(root);
  if (relative(root, writer.root) !== '') {
    throw new Error(`Export directory is redirected: ${root}`);
  }
  const staging = await mkdtemp(join(root, 'verdict-export-'));
  try {
    const staged = writer.scope(basename(staging));
    for (const [name, source] of contents) await staged.write([`${name}.tmp`], source);
    for (const name of contents.keys()) {
      await checkOutputDirectory(root);
      await checkOutputDirectory(staging);
      await rename(join(staging, `${name}.tmp`), join(root, name));
    }
  } finally {
    await checkOutputDirectory(root);
    await rm(staging, { recursive: true, force: true });
  }

  return { files, skipped };
}
