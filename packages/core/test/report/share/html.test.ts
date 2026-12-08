import type { SharedReport } from '@verdict/shared';
import { describe, expect, it } from 'vitest';
import { renderSharedReport } from '../../../src/report/share/html.js';

const STARTED = Date.UTC(2026, 11, 1, 9, 30, 0);

function report(score: unknown): SharedReport {
  return {
    format: 'verdict.report',
    version: 1,
    sharedAt: STARTED + 600_000,
    engineVersion: '0.7.0',
    run: {
      id: '41',
      project: { id: 'p1', name: 'northwind-shop' },
      target: { kind: 'managed', url: null },
      origins: [],
      mode: 'standard',
      status: 'completed',
      phase: 'done',
      startedAt: STARTED,
      finishedAt: STARTED + 154_000,
      partial: false,
      score: score as SharedReport['run']['score'],
      metrics: {},
    },
    pages: [],
    specs: [],
    results: [
      {
        id: 'r1',
        specId: 's1',
        specRevisionId: 's1-1',
        status: 'failed',
        attempts: 2,
        durationMs: 4_200,
        failedStepIndex: 2,
        errorMessage: 'Expected "Order placed"',
        actionHistory: [],
        healed: false,
        heal: null,
      },
      {
        id: 'r2',
        specId: 's2',
        specRevisionId: 's2-1',
        status: 'passed',
        attempts: 1,
        durationMs: 900,
        failedStepIndex: null,
        errorMessage: null,
        actionHistory: [],
        healed: false,
        heal: null,
      },
    ],
    findings: [],
  };
}

describe('renderSharedReport', () => {
  it('shows the health score, sub-scores, timings and a summary', () => {
    const html = renderSharedReport(
      report({
        overall: 0.82,
        functional: 0.9,
        stability: 0.75,
        a11y: null,
        security: 0.6,
        notes: ['Accessibility was not scanned'],
      }),
    );
    expect(html).toContain('<h2>Health score</h2>');
    expect(html).toContain('82<span> / 100</span>');
    for (const row of [
      '<th>Functional</th><td>90</td>',
      '<th>Stability</th><td>75</td>',
      '<th>Accessibility</th><td>n/a</td>',
      '<th>Security</th><td>60</td>',
    ]) {
      expect(html).toContain(row);
    }
    expect(html).toContain('Accessibility was not scanned');
    expect(html).toContain('2026-12-01 09:30:00 UTC');
    expect(html).toContain('<dt>Duration</dt><dd>2 min 34 s</dd>');
    expect(html).toContain('1 of 2 tests passed · 0 findings · 0 pages');
    expect(html).toContain('failed (2 attempts)');
    expect(html).toContain('Step 3: Expected &quot;Order placed&quot;');
    expect(html).toContain('<td>4 s</td>');
    expect(html).not.toMatch(/<script\b/i);
  });

  it('says so when the run has no health score', () => {
    expect(renderSharedReport(report(null))).toContain('<p>No health score.</p>');
  });
});
