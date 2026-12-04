import { z } from 'zod';
import { SpecOriginSchema, TestCategorySchema, TestPrioritySchema } from '../domain/index.js';
import { isValidUrlPattern } from './url-pattern.js';

// TestSpec DSL (SPEC §5, ADR-0003): the only test format the LLM produces. Every string field is
// length-bounded; locators are semantic only (no CSS or XPath); URLs are relative app paths or
// patterns in the grammar of §5.1.

/**
 * Playwright's ARIA role union, kept in sync with `Parameters<Page['getByRole']>[0]`
 * (checked at compile time in the DSL tests).
 */
export const AriaRoleValues = [
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'checkbox',
  'code',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'marquee',
  'math',
  'meter',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'navigation',
  'none',
  'note',
  'option',
  'paragraph',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'superscript',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
] as const;
export const AriaRoleSchema = z.enum(AriaRoleValues);
export type AriaRole = z.infer<typeof AriaRoleSchema>;

const shortText = z.string().max(120);

export const LocatorSchema = z.discriminatedUnion('by', [
  z.object({ by: z.literal('role'), role: AriaRoleSchema, name: shortText.optional() }),
  z.object({ by: z.literal('label'), text: shortText }),
  z.object({ by: z.literal('placeholder'), text: shortText }),
  z.object({ by: z.literal('text'), text: shortText }),
  z.object({ by: z.literal('testid'), id: shortText }),
]);
export type Locator = z.infer<typeof LocatorSchema>;

/** A URL pattern in the grammar of SPEC §5.1. */
export const UrlPatternSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(isValidUrlPattern, { error: 'Invalid URL pattern (SPEC §5.1)' });

/**
 * Relative path on the app origin. Network-path references ("//host", "/\host"), backslashes,
 * whitespace, control characters and schemes are rejected; NetworkPolicy checks the resolved
 * origin again (SPEC §4.4).
 */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is rejected
const APP_PATH_PATTERN = /^\/(?![/\\])[^\\\s\x00-\x1f\x7f]*$/;
export const AppPathSchema = z.string().max(300).regex(APP_PATH_PATTERN);

const statusCode = z.number().int().min(100).max(599);
const windowMs = z.number().int().min(0).max(5000).default(0);

export const GotoStepSchema = z.object({ action: z.literal('goto'), path: AppPathSchema });
export const ClickStepSchema = z.object({ action: z.literal('click'), target: LocatorSchema });
export const FillStepSchema = z.object({
  action: z.literal('fill'),
  target: LocatorSchema,
  value: z.string().max(200),
});
export const SelectStepSchema = z.object({
  action: z.literal('select'),
  target: LocatorSchema,
  value: z.string().max(200),
});
export const PressStepSchema = z.object({
  action: z.literal('press'),
  key: z.enum(['Enter', 'Escape', 'Tab']),
});
export const WaitForUrlStepSchema = z.object({
  action: z.literal('wait_for_url'),
  pattern: UrlPatternSchema,
});
export const ExpectVisibleStepSchema = z.object({
  action: z.literal('expect_visible'),
  target: LocatorSchema,
});
export const ExpectTextStepSchema = z.object({
  action: z.literal('expect_text'),
  target: LocatorSchema,
  text: z.string().max(200),
});
export const ExpectUrlStepSchema = z.object({
  action: z.literal('expect_url'),
  pattern: UrlPatternSchema,
});

// Observation assertions (SPEC §5.2). They evaluate what the context-level listeners recorded
// since the test started, optionally extended by an observation window.

/** Status of the last main-document response. */
export const ExpectDocumentStatusStepSchema = z
  .object({
    action: z.literal('expect_document_status'),
    min: statusCode.default(200),
    max: statusCode.default(299),
  })
  .refine((step) => step.min <= step.max, { error: 'min must not exceed max', path: ['max'] });
export const ExpectNoPageErrorsStepSchema = z.object({
  action: z.literal('expect_no_page_errors'),
  windowMs,
});
export const ExpectNoConsoleErrorsStepSchema = z.object({
  action: z.literal('expect_no_console_errors'),
  windowMs,
});
/** No 5xx response from an OriginSet origin. */
export const ExpectNoServerErrorsStepSchema = z.object({
  action: z.literal('expect_no_server_errors'),
  windowMs,
});
export const ExpectResponseStepSchema = z.object({
  action: z.literal('expect_response'),
  urlPattern: UrlPatternSchema,
  status: statusCode,
});

/** Produced only by OpenApiSpecFactory (SPEC §9.4), never accepted from the LLM. */
export const ApiGetStepSchema = z.object({
  action: z.literal('api_get'),
  path: AppPathSchema,
  expectStatus: z.number().int(),
  schemaRef: z.string().max(200).optional(),
});

const llmStepOptions = [
  GotoStepSchema,
  ClickStepSchema,
  FillStepSchema,
  SelectStepSchema,
  PressStepSchema,
  WaitForUrlStepSchema,
  ExpectVisibleStepSchema,
  ExpectTextStepSchema,
  ExpectUrlStepSchema,
  ExpectDocumentStatusStepSchema,
  ExpectNoPageErrorsStepSchema,
  ExpectNoConsoleErrorsStepSchema,
  ExpectNoServerErrorsStepSchema,
  ExpectResponseStepSchema,
] as const;

/** Every step, including internal-only ones. */
export const StepSchema = z.discriminatedUnion('action', [...llmStepOptions, ApiGetStepSchema]);
export type Step = z.infer<typeof StepSchema>;
export type StepInput = z.input<typeof StepSchema>;
export type StepAction = Step['action'];

/** The steps the LLM may produce: everything except `api_get`. */
export const LlmStepSchema = z.discriminatedUnion('action', [...llmStepOptions]);
export type LlmStep = z.infer<typeof LlmStepSchema>;

/** Observation assertions evaluated over the listeners installed before navigation. */
export const ObservationStepActions = [
  'expect_document_status',
  'expect_no_page_errors',
  'expect_no_console_errors',
  'expect_no_server_errors',
  'expect_response',
] as const satisfies readonly StepAction[];
export type ObservationStepAction = (typeof ObservationStepActions)[number];

/** Steps the Phase 1 smoke runner supports (SPEC §5.2). */
export const SmokeStepActions = [
  'goto',
  ...ObservationStepActions,
] as const satisfies readonly StepAction[];
export type SmokeStepAction = (typeof SmokeStepActions)[number];

export const TestSpecSlugSchema = z.string().regex(/^[a-z0-9-]{3,80}$/);

const specFields = {
  slug: TestSpecSlugSchema,
  title: z.string().max(120),
  category: TestCategorySchema,
  priority: TestPrioritySchema,
  requiresAuth: z.boolean(),
};

export const TestSpecSchema = z.object({
  ...specFields,
  steps: z.array(StepSchema).min(1).max(20),
  origin: SpecOriginSchema,
});
export type TestSpec = z.infer<typeof TestSpecSchema>;
export type TestSpecInput = z.input<typeof TestSpecSchema>;

/**
 * The LLM-facing schema: no `api_get` step and no `origin`; Verdict sets the origin itself.
 * Whether a spec is kept for regression is lifecycle (`test_specs.status`), not provenance.
 */
export const LlmTestSpecSchema = z.object({
  ...specFields,
  steps: z.array(LlmStepSchema).min(1).max(20),
});
export type LlmTestSpec = z.infer<typeof LlmTestSpecSchema>;
