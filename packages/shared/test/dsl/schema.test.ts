import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AppPathSchema,
  AriaRoleValues,
  LlmStepSchema,
  LlmTestSpecSchema,
  LocatorSchema,
  SmokeStepActions,
  StepSchema,
  TestSpecSchema,
  type AriaRole,
  type TestSpecInput,
} from '@verdict/shared';

// Compile-time: the role list equals Playwright's getByRole union in both directions.
type PlaywrightRole = Parameters<Page['getByRole']>[0];
const rolesCoverPlaywright: Record<PlaywrightRole, true> = Object.fromEntries(
  AriaRoleValues.map((role) => [role, true]),
) as Record<AriaRole, true>;
const playwrightCoversRoles: PlaywrightRole[] = [...AriaRoleValues];

const smokeSpec: TestSpecInput = {
  slug: 'smoke-home',
  title: 'Home page loads',
  category: 'smoke',
  priority: 'p0',
  requiresAuth: false,
  origin: 'smoke',
  steps: [
    { action: 'goto', path: '/' },
    { action: 'expect_document_status' },
    { action: 'expect_no_page_errors' },
    { action: 'expect_no_console_errors', windowMs: 500 },
    { action: 'expect_no_server_errors' },
    { action: 'expect_response', urlPattern: '/api/**', status: 200 },
  ],
};

describe('ARIA roles', () => {
  it('match Playwright', () => {
    expect(Object.keys(rolesCoverPlaywright)).toHaveLength(AriaRoleValues.length);
    expect(new Set(playwrightCoversRoles).size).toBe(AriaRoleValues.length);
  });
});

describe('AppPathSchema', () => {
  it.each(['/', '/orders/42', '/search?q=a%20b', '/a/../b', '/#x'])('accepts %s', (path) => {
    expect(AppPathSchema.safeParse(path).success).toBe(true);
  });

  it.each([
    '//evil.test/x',
    '/\\evil.test',
    '/a\\b',
    'http://evil.test/',
    'javascript:alert(1)',
    'orders',
    '',
    '/a b',
    '/a\tb',
    '/\t/evil.test',
    '/a\nb',
    '/a\u0000',
    '/a\u007f',
    `/${'a'.repeat(300)}`,
  ])('rejects %j', (path) => {
    expect(AppPathSchema.safeParse(path).success).toBe(false);
  });
});

describe('LocatorSchema', () => {
  it('accepts every locator kind', () => {
    for (const locator of [
      { by: 'role', role: 'button', name: 'Save' },
      { by: 'role', role: 'link' },
      { by: 'label', text: 'Email' },
      { by: 'placeholder', text: 'Search' },
      { by: 'text', text: 'Welcome' },
      { by: 'testid', id: 'submit' },
    ]) {
      expect(LocatorSchema.safeParse(locator).success).toBe(true);
    }
  });

  it('rejects CSS, XPath, unknown roles and long text', () => {
    expect(LocatorSchema.safeParse({ by: 'css', selector: '#x' }).success).toBe(false);
    expect(LocatorSchema.safeParse({ by: 'xpath', selector: '//a' }).success).toBe(false);
    expect(LocatorSchema.safeParse({ by: 'role', role: 'banana' }).success).toBe(false);
    expect(LocatorSchema.safeParse({ by: 'text', text: 'x'.repeat(121) }).success).toBe(false);
  });
});

describe('StepSchema', () => {
  it('fills observation defaults', () => {
    expect(StepSchema.parse({ action: 'expect_document_status' })).toEqual({
      action: 'expect_document_status',
      min: 200,
      max: 299,
    });
    expect(StepSchema.parse({ action: 'expect_no_page_errors' })).toEqual({
      action: 'expect_no_page_errors',
      windowMs: 0,
    });
    expect(StepSchema.parse({ action: 'expect_no_server_errors' })).toEqual({
      action: 'expect_no_server_errors',
      windowMs: 0,
    });
  });

  it.each([
    { action: 'expect_document_status', min: 99 },
    { action: 'expect_document_status', max: 600 },
    { action: 'expect_document_status', min: 300, max: 200 },
    { action: 'expect_document_status', min: 200.5 },
    { action: 'expect_no_console_errors', windowMs: 5001 },
    { action: 'expect_no_page_errors', windowMs: -1 },
    { action: 'expect_response', urlPattern: '/a*', status: 200 },
    { action: 'expect_response', urlPattern: '/api' },
    { action: 'wait_for_url', pattern: 'orders' },
    { action: 'goto', path: '//evil.test' },
    { action: 'press', key: 'F5' },
    { action: 'fill', target: { by: 'label', text: 'x' }, value: 'x'.repeat(201) },
    { action: 'run_js', code: 'alert(1)' },
  ])('rejects %j', (step) => {
    expect(StepSchema.safeParse(step).success).toBe(false);
  });

  it('accepts api_get internally but not from the LLM', () => {
    const step = { action: 'api_get', path: '/api/health', expectStatus: 200 };
    expect(StepSchema.safeParse(step).success).toBe(true);
    expect(LlmStepSchema.safeParse(step).success).toBe(false);
  });

  it('lists the smoke subset', () => {
    expect(SmokeStepActions).toEqual([
      'goto',
      'expect_document_status',
      'expect_no_page_errors',
      'expect_no_console_errors',
      'expect_no_server_errors',
      'expect_response',
    ]);
  });
});

describe('TestSpecSchema', () => {
  it('accepts a smoke spec', () => {
    const spec = TestSpecSchema.parse(smokeSpec);
    expect(spec.steps).toHaveLength(6);
    expect(spec.steps[1]).toEqual({ action: 'expect_document_status', min: 200, max: 299 });
  });

  it.each([
    ['slug too short', { slug: 'ab' }],
    ['slug uppercase', { slug: 'Smoke-Home' }],
    ['title too long', { title: 'x'.repeat(121) }],
    ['unknown category', { category: 'perf' }],
    ['unknown priority', { priority: 'p3' }],
    ['unknown origin', { origin: 'manual' }],
    ['no steps', { steps: [] }],
    [
      'too many steps',
      { steps: Array.from({ length: 21 }, () => ({ action: 'goto', path: '/' })) },
    ],
  ])('rejects %s', (_name, patch) => {
    expect(TestSpecSchema.safeParse({ ...smokeSpec, ...patch }).success).toBe(false);
  });
});

describe('LlmTestSpecSchema', () => {
  const llmSpec: Omit<TestSpecInput, 'origin'> = {
    slug: smokeSpec.slug,
    title: smokeSpec.title,
    category: smokeSpec.category,
    priority: smokeSpec.priority,
    requiresAuth: smokeSpec.requiresAuth,
    steps: smokeSpec.steps,
  };

  it('accepts a spec without origin and drops an origin sent by the model', () => {
    expect(LlmTestSpecSchema.parse(llmSpec)).not.toHaveProperty('origin');
    expect(LlmTestSpecSchema.parse(smokeSpec)).not.toHaveProperty('origin');
  });

  it('rejects api_get', () => {
    const spec = { ...llmSpec, steps: [{ action: 'api_get', path: '/api', expectStatus: 200 }] };
    expect(LlmTestSpecSchema.safeParse(spec).success).toBe(false);
  });

  it('converts to JSON Schema without api_get or origin', () => {
    const json = JSON.stringify(z.toJSONSchema(LlmTestSpecSchema, { io: 'input' }));
    expect(json).not.toContain('api_get');
    expect(json).not.toContain('"origin"');
    expect(json).toContain('expect_no_server_errors');
  });
});
