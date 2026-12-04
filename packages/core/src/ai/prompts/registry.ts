import { createHash } from 'node:crypto';
import { RunModeSchema } from '@verdict/shared';
import { PROMPT_TEMPLATES } from './templates.js';

export type PromptName = keyof typeof PROMPT_TEMPLATES;
/** Pass project content and plan as text, and existingSpecs as a JSON list of IDs and titles. */
export type PromptVariables = Readonly<Record<string, string | number>>;

export const PROMPT_VERSION = '1';

const PLACEHOLDER = /\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g;

function renderVariable(name: string, value: string | number | undefined): string {
  if (name === 'mode') {
    const mode = RunModeSchema.safeParse(value);
    if (mode.success) return mode.data;
    throw new TypeError('Prompt variable "mode" must be a run mode');
  }
  if (name === 'maxTests') {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return String(value);
    }
    throw new TypeError('Prompt variable "maxTests" must be a non-negative safe integer');
  }
  if (typeof value !== 'string') throw new TypeError(`Prompt variable "${name}" must be a string`);
  // Encode markup characters so project data cannot introduce a literal closing tag.
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function templateFor(name: PromptName): string {
  if (!Object.hasOwn(PROMPT_TEMPLATES, name)) throw new TypeError(`Unknown prompt "${name}"`);
  return PROMPT_TEMPLATES[name];
}

/** Renders the embedded prompt templates without reading files at runtime. */
export class PromptRegistry {
  render(name: PromptName, vars: PromptVariables): string {
    const template = templateFor(name);
    const used = new Set<string>();
    const result = template.replace(PLACEHOLDER, (_placeholder: string, key: string) => {
      if (!Object.hasOwn(vars, key)) throw new TypeError(`Missing prompt variable "${key}"`);
      used.add(key);
      return renderVariable(key, vars[key]);
    });
    for (const key of Object.keys(vars)) {
      if (!used.has(key)) throw new TypeError(`Unexpected prompt variable "${key}"`);
    }
    return result;
  }

  hash(name: PromptName): string {
    return createHash('sha256').update(templateFor(name)).update(PROMPT_VERSION).digest('hex');
  }
}
