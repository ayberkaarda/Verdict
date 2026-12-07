// eslint-disable-next-line no-restricted-imports -- test-only: records demo inputs on request
import { readFileSync, writeFileSync } from 'node:fs';
// eslint-disable-next-line no-restricted-imports -- test-only: the recording switch
import { env } from 'node:process';
import { describe, expect, it } from 'vitest';
import type { DemoVariant } from '../src/dev/demo-run';
import { demoHistoryRuns, demoRunEvents } from '../src/dev/demo-run';
import {
  type DemoScoreEntry,
  clearMissingDemoScores,
  missingDemoScores,
} from '../src/dev/demo-scores';
import { DEMO_PROBE_KINDS } from '../src/dev/demo-probes';
import { DEMO_AUDIT_KINDS, type DemoScanner } from '../src/dev/demo-security';

const RECORDED = new URL('../src/dev/demo-scores.json', import.meta.url);

/** Every run the preview, the demo backend and the tests replay. */
function variants(): DemoVariant[] {
  const scanners: (DemoScanner | undefined)[] = [
    undefined,
    ...DEMO_AUDIT_KINDS.flatMap((audit) => [{ audit }, { audit, incomplete: true }]),
  ];
  const list: DemoVariant[] = [];
  for (const mode of ['quick', 'standard', 'deep'] as const) {
    for (const planner of [false, true]) {
      for (const adaptive of [false, true]) {
        for (const openapi of [false, true]) {
          for (const apiFails of [false, true]) {
            for (const scanner of mode === 'quick' ? [undefined] : scanners) {
              list.push({ mode, planner, adaptive, openapi, apiFails, visual: true, scanner });
            }
          }
        }
      }
    }
  }
  // Deep runs with probes, as the demo backend and the preview play them (adaptive, no failed
  // service): every probe outcome with every complete scan.
  for (const planner of [false, true]) {
    for (const openapi of [false, true]) {
      for (const audit of DEMO_AUDIT_KINDS) {
        for (const probes of DEMO_PROBE_KINDS) {
          list.push({
            mode: 'deep',
            planner,
            adaptive: true,
            openapi,
            apiFails: false,
            visual: true,
            scanner: { audit },
            probes,
          });
        }
      }
    }
  }
  return list;
}

describe('recorded demo scores', () => {
  it('has an engine-recorded final score for every demo run, and every score of the default run', () => {
    clearMissingDemoScores();
    for (const variant of variants()) {
      demoRunEvents(variant);
    }
    demoHistoryRuns(Date.now());
    const finals = missingDemoScores().filter((miss) => miss.final);
    clearMissingDemoScores();
    demoRunEvents({});
    const missing = [...finals, ...missingDemoScores()].map((miss) => miss.input);
    if (missing.length > 0 && env['VERDICT_RECORD_DEMO_SCORES'] === '1') {
      // Recording: append the inputs; the core scorer test fills in their scores.
      const file = JSON.parse(readFileSync(RECORDED, 'utf8')) as { entries: DemoScoreEntry[] };
      file.entries.push(...missing.map((input) => ({ input, score: null })));
      writeFileSync(RECORDED, `${JSON.stringify(file, null, 1)}\n`);
    }
    expect(missing).toEqual([]);
  });
});
