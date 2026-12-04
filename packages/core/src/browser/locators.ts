import type { Locator as DslLocator } from '@verdict/shared';
import type { Locator, Page } from 'playwright';

// DSL locators (SPEC §5) mapped to Playwright's user-facing locators. There are no CSS or XPath
// selectors. A role's accessible name is matched exactly; label, placeholder and text use
// Playwright's default (case-insensitive substring) and fall back to an exact match when the
// default is ambiguous. Self-heal (SPEC §9.2) is not part of this runner: a locator that does
// not resolve fails its step.

export function buildLocator(page: Page, target: DslLocator, exact = false): Locator {
  switch (target.by) {
    case 'role':
      return page.getByRole(
        target.role,
        target.name === undefined ? {} : { name: target.name, exact: true },
      );
    case 'label':
      return page.getByLabel(target.text, { exact });
    case 'placeholder':
      return page.getByPlaceholder(target.text, { exact });
    case 'text':
      return page.getByText(target.text, { exact });
    case 'testid':
      return page.getByTestId(target.id);
  }
}

/** `true` when an exact variant can narrow an ambiguous match. */
export function hasExactVariant(target: DslLocator): boolean {
  return target.by === 'label' || target.by === 'placeholder' || target.by === 'text';
}

/** A readable, unredacted description such as `role=button "Sign in"` or `label "Email"`. */
export function describeLocator(target: DslLocator): string {
  switch (target.by) {
    case 'role':
      return target.name === undefined
        ? `role=${target.role}`
        : `role=${target.role} ${JSON.stringify(target.name)}`;
    case 'label':
      return `label ${JSON.stringify(target.text)}`;
    case 'placeholder':
      return `placeholder ${JSON.stringify(target.text)}`;
    case 'text':
      return `text ${JSON.stringify(target.text)}`;
    case 'testid':
      return `testid ${JSON.stringify(target.id)}`;
  }
}

/** The locator's own text: label, placeholder, visible text, accessible name or test id. */
export function locatorText(target: DslLocator): string {
  switch (target.by) {
    case 'role':
      return target.name ?? '';
    case 'testid':
      return target.id;
    default:
      return target.text;
  }
}
