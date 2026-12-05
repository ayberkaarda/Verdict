// The ADAPTING request (SPEC §4.7) is a generate call with the adaptive prompt pair: same
// variables, its own templates and its own `ai_runs.prompt_hash`.
import { describe, expect, it } from 'vitest';
import { ADAPTIVE_PROMPTS, GENERATOR_PROMPTS, SpecGenerator } from '../../../src/ai/generator.js';
import type { PlanningContext, TestPlan } from '../../../src/ai/planner.js';
import { redactor } from '../planner/fake-provider.js';

const context: PlanningContext = {
  mode: 'standard',
  maxTests: 4,
  projectName: 'demo',
  routes: ['/', '/pricing'],
  pages: [{ url: 'http://localhost:3000/pricing', title: 'Pricing', status: 200 }],
};

const plan: TestPlan = {
  tests: [
    {
      title: 'Cover /pricing',
      category: 'custom',
      priority: 'p2',
      entryPath: '/pricing',
      goal: 'No functional test covers this page yet; exercise its main controls',
      requiresAuth: false,
    },
  ],
};

describe('adaptive prompts', () => {
  it('renders the focus areas and existing specs with the adaptive templates', () => {
    const generator = new SpecGenerator();
    const messages = generator.messages({ context, plan, prompts: ADAPTIVE_PROMPTS }, redactor(), [
      { slug: 'home-heading', title: 'Home page shows its heading' },
    ]);
    expect(messages[0]?.content).toContain('Extend an existing browser test run');
    const user = messages[1]?.content ?? '';
    expect(user).toContain('Adaptive maxTests: 4');
    expect(user).toContain('Focus areas from the analysis of this run.');
    expect(user).toContain('Cover /pricing');
    expect(user).toContain('home-heading');
  });

  it('keeps the generator prompt by default and hashes each pair apart', () => {
    const generator = new SpecGenerator();
    const messages = generator.messages({ context, plan }, redactor(), []);
    expect(messages[0]?.content).toContain('Generate functional browser tests');
    expect(generator.promptHash).toBe(generator.promptHashOf(GENERATOR_PROMPTS));
    expect(generator.promptHashOf(ADAPTIVE_PROMPTS)).not.toBe(generator.promptHash);
  });
});
